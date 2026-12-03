local obs = obslua
local phone = "Camera - Phone"
local facecam = "Camera - Facecam"
local first_break = "Break - Travoltathon Pt1"
local second_break = "Break - Travoltathon Pt2 + Vampire"
local pt1 = "Travoltathon Pt1"
local pt2 = "Travoltathon Pt2"
local vampire = "Vampire Humaniste - Emotions"
local fade_ms = 500

local camera
local program
local cue
local reset_at
local hotkeys = {}

local function with_source(name, action)
    local source = obs.obs_get_source_by_name(name)
    if source == nil then return nil end
    local value = action(source)
    obs.obs_source_release(source)
    return value
end

local function program_name()
    local source = obs.obs_frontend_get_current_scene()
    if source == nil then return nil end
    local name = obs.obs_source_get_name(source)
    obs.obs_source_release(source)
    return name
end

local function select_scene(name)
    if program_name() == name then return end
    with_source(name, obs.obs_frontend_set_current_scene)
end

local function set_second_break_item(name, visible)
    with_source(second_break, function(source)
        local scene = obs.obs_scene_from_source(source)
        local item = scene and obs.obs_scene_find_source(scene, name)
        if item ~= nil then obs.obs_sceneitem_set_visible(item, visible) end
    end)
end

local function reset_second_break()
    set_second_break_item(vampire, false)
    set_second_break_item(pt2, true)
end

local function is_camera(name)
    return name == phone or name == facecam
end

local function return_to_camera()
    select_scene(camera or facecam)
end

local function now_ms()
    return obs.os_gettime_ns() / 1000000
end

local function observe_program(name)
    if name == program then return end
    if program == second_break then reset_at = now_ms() + fade_ms + 100 end
    program = name
    cue = nil
    if is_camera(name) then
        camera = name
    elseif name == first_break then
        cue = {kind = "single", media = pt1}
    elseif name == second_break then
        reset_second_break()
        reset_at = nil
        cue = {kind = "first", media = pt2}
    end
end

local function tick()
    observe_program(program_name())
    if reset_at ~= nil and now_ms() >= reset_at then
        reset_second_break()
        reset_at = nil
    end
    if cue == nil then return end

    local state = with_source(cue.media, obs.obs_source_media_get_state)
    if cue.kind == "opening" then
        local position = with_source(vampire, obs.obs_source_media_get_time) or 0
        if state == obs.OBS_MEDIA_STATE_PLAYING and position > 0 then
            set_second_break_item(pt2, false)
            cue = {kind = "single", media = vampire}
        elseif now_ms() >= cue.deadline or state == obs.OBS_MEDIA_STATE_ERROR then
            cue = nil
            if program_name() == program then return_to_camera() end
        end
    elseif state == obs.OBS_MEDIA_STATE_ENDED or state == obs.OBS_MEDIA_STATE_ERROR then
        if cue.kind == "first" and state == obs.OBS_MEDIA_STATE_ENDED then
            set_second_break_item(vampire, true)
            cue = {kind = "opening", media = vampire, deadline = now_ms() + 5000}
        else
            cue = nil
            if program_name() == program then return_to_camera() end
        end
    end
end

local function bind(settings, name, label, action)
    local id = obs.obs_hotkey_register_frontend(name, label, function(pressed)
        if pressed then action() end
    end)
    hotkeys[name] = id
    local keys = obs.obs_data_get_array(settings, name)
    if keys ~= nil then
        obs.obs_hotkey_load(id, keys)
        obs.obs_data_array_release(keys)
    end
end

function script_description()
    return "Weekends Never Ended Program cues. Ctrl+Shift+1/2 selects a camera. Ctrl+Shift+3 plays Pt1. Ctrl+Shift+4 plays Pt2 and Vampire. Ctrl+Shift+5 returns to camera."
end

function script_load(settings)
    bind(settings, "wne_phone", "Cut to Phone", function() select_scene(phone) end)
    bind(settings, "wne_facecam", "Cut to Facecam", function() select_scene(facecam) end)
    bind(settings, "wne_pt1", "Play Travoltathon Pt1", function() select_scene(first_break) end)
    bind(settings, "wne_pt2", "Play Travoltathon Pt2 + Vampire", function() select_scene(second_break) end)
    bind(settings, "wne_cameras", "Return to last camera", return_to_camera)
    obs.timer_add(tick, 50)
end

function script_save(settings)
    for name, id in pairs(hotkeys) do
        local keys = obs.obs_hotkey_save(id)
        obs.obs_data_set_array(settings, name, keys)
        obs.obs_data_array_release(keys)
    end
end

function script_unload()
    obs.timer_remove(tick)
end
