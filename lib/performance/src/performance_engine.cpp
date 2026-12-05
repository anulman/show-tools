#include "performance_engine.h"
#include "patch_engine.h"
#include "compiled_program.h"
#include "input_router.h"
#include "bar_jump_gesture.h"
#include "shake_percussion.h"
#include "tuner.h"
#include <cstddef>
#include <limits>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <new>
#include <optional>

namespace {
constexpr double safe_frame = 9007199254740991.0;
constexpr double infinity = 1e300;
constexpr int telemetry_capacity = 512;
constexpr int dedup_capacity = 256;
static_assert(PF_EVENT_CHANNELS == PF_EVENT_STATE + PF_FIELDS);
static_assert(PF_EVENT_CUE == PF_EVENT_CHANNELS + PF_CHANNELS * PF_CHANNEL_FIELDS);
static_assert(PF_EVENT_FIELDS == PF_EVENT_INPUT_EDGE + 1);
static_assert(PF_CUE_FIELDS == PF_CUE_POSITIONS + ST_HITS);
static_assert(sizeof(double) == 8 && std::numeric_limits<double>::is_iec559);
static_assert(sizeof(pf_effect_definition) == PF_EFFECT_BYTES);
static_assert(offsetof(pf_effect_definition, type) == PF_EFFECT_TYPE_OFFSET);
static_assert(offsetof(pf_effect_definition, version) == PF_EFFECT_VERSION_OFFSET);
static_assert(offsetof(pf_effect_definition, parameters) == PF_EFFECT_HALL_REVERB_WET_OFFSET);
static_assert(offsetof(pf_effect_definition, parameters) + offsetof(pf_slapback_parameters, delay_ms) == PF_EFFECT_DELAY_OFFSET);
static_assert(offsetof(pf_effect_definition, parameters) + offsetof(pf_slapback_parameters, feedback) == PF_EFFECT_FEEDBACK_OFFSET);
static_assert(offsetof(pf_effect_definition, parameters) + offsetof(pf_slapback_parameters, wet) == PF_EFFECT_WET_OFFSET);
struct Cue {
  int kind = PF_NONE, timing = PF_NOW, capture = PF_CONTINUOUS, variant = -1, hits = 0;
  double radius = 0, positions[ST_HITS]{};
};
struct ProgramEvent { int beat = 0, channel = 0; double gain = 1; };
struct Playback { int bar = 1, channel = 0, variant = 0; };
struct Song {
  int bars = 1, end = 1, length = 4, event_count = 0, playback_count = 0;
  Cue* cues = nullptr;
  ProgramEvent* events = nullptr;
  Playback* playback = nullptr;
  ~Song() { delete[] cues; delete[] events; delete[] playback; }
};
struct Pending { bool present = false; Cue cue; double target = 0; };
struct Dedup { bool present = false; uint16_t id[200]{}; uint32_t length = 0; int control = 0; double value = 0; };
struct ClockCommand { bool present = false; double client = 0, epoch = 0, native = 0; };
struct RunRequest { double bpm; int count, start, end, loop, automatic; };
struct VocalPreflight { RunRequest run{}; int stage = 0; uint64_t held = 0; double hold_frame = 0; };
constexpr int waiting_reference = 1, playing_reference = 2, waiting_first_take = 3;

bool integer(double value) { return std::isfinite(value) && std::floor(value) == value && std::abs(value) <= safe_frame; }
bool flag(int value) { return value == 0 || value == 1; }
bool whitespace(uint16_t value) {
  return (value >= 0x0009 && value <= 0x000d) || value == 0x0020 || value == 0x00a0
    || value == 0x1680 || (value >= 0x2000 && value <= 0x200a) || value == 0x2028
    || value == 0x2029 || value == 0x202f || value == 0x205f || value == 0x3000 || value == 0xfeff;
}
bool channel(int value) { return value >= 0 && value < PF_CHANNELS; }
bool numeric_channel(double value) { return integer(value) && value >= 0 && value < PF_CHANNELS; }
bool frame(double value) { return std::isfinite(value) && std::abs(value) <= safe_frame; }
}

struct EffectProfile {
  std::unique_ptr<patches::Rack> rack;
  pf_effect_definition definitions[PF_MAX_LIVE_EFFECTS]{};
  uint32_t count = 0, revision = 0;
};
struct BeatForecast {
  double beat_id = -1, target_frame = -1, observed_frame = 0, clock_epoch = 0, clock_revision = 0;
};
struct pf_engine {
  performance_input::Router inputs;
  performance_input::BarJumpGesture bar_jump;
  std::optional<performance_input::JumpTarget> jump_on_crossing;
  std::unique_ptr<tuner::Engine> tuning;
  std::unique_ptr<patches::ShakePercussion> percussion;
  bool tambourine_armed = false, required_tuning = false, tuning_complete = false, tuner_output = true;
  std::optional<RunRequest> tuning_run;
  VocalPreflight preflight;
  bt_tracker* tracker = nullptr;
  st_engine* sampler = nullptr;
  sq_engine* sequencer = nullptr;
  Song* song = nullptr;
  std::unique_ptr<compiled::Program> compiled;
  EffectProfile profiles[PF_VOICE_PROFILES];
  double tempo_info[PF_TEMPO_FIELDS]{};
  double tempo_epoch = -1, pedal_tempo_beat = -1;
  bool live_authorized = false, cue_button_held = false;
  double light_run = 0, light_sequence = 0;
  int jiggle_travel = 4, jiggle_reversal = 2;
  double light_image[PF_LIGHT_FIELDS]{};
  BeatForecast published_beat_forecast;
  double rate = 0, processed = 0, bpm = 120, epoch = 1, clock_beat = 0, clock_frame = 0, click_origin = 0, max_seconds = 30;
  int mode = PF_TRACKER, phase = PF_IDLE, start = 1, end = 1, selected = 2, beats_per_bar = 4;
  int bar = -1, beat = -1, count_beats = 0, count_elapsed = 0, count_remaining = 0, position = -1;
  double last_beat = -1, run_epoch = -1, sequence = 0, clock_sequence = 0, client_sequence = -1;
  bool restart_at_end = false;
  bool finishing_printed_run = false;
  bool loop = false, automatic = false, song_click = false, generic_click = false, microphone = false;
  bool used[PF_CHANNELS]{}, suppressed[PF_CHANNELS]{};
  int tap_position[PF_CHANNELS]{};
  Pending pending[PF_CHANNELS];
  double resume[PF_CHANNELS]{-1, -1, -1, -1};
  int error_code = PF_OK;
  const char* error = "";
  float* clicks[2]{};
  int click_length = 0, click_accent = 0;
  double click_start = -infinity, click_gain = 1;
  double telemetry[telemetry_capacity][BT_E_COUNT]{};
  unsigned telemetry_head = 0, telemetry_count = 0, telemetry_drops = 0;
  double events[PF_EVENT_CAPACITY][PF_EVENT_FIELDS]{};
  unsigned event_head = 0, event_count = 0, event_drops = 0;
  Dedup dedup[dedup_capacity];
  unsigned dedup_cursor = 0;
  ClockCommand commands[64];
  unsigned command_cursor = 0;
  int trigger_count = 0;
  ProgramEvent triggers[PF_MAX_EVENTS];
};

namespace {
int fail(pf_engine* engine, int code, const char* message = nullptr) {
  if (engine) { engine->error_code = code; engine->error = message ? message : pf_message(code); }
  return -1;
}
int accepted(pf_engine* engine) { engine->error_code = PF_OK; engine->error = ""; return 0; }
bool recording(const pf_engine* engine, int id) {
  double data[ST_SLOT_FIELDS]; st_slot_info(engine->sampler, id, 0, data);
  return data[ST_SLOT_RECORDING] != 0;
}
bool running(const pf_engine* engine) {
  return engine->phase == PF_COUNT_IN || engine->phase == PF_PLAYING || engine->finishing_printed_run;
}
bool tuner_waits_for_mushroom(const pf_engine* engine) {
  return engine->tuning_run.has_value() && engine->tuning_complete;
}
int gesture_preflight_button(const pf_engine* engine) {
  return engine->compiled && engine->preflight.stage >= waiting_first_take
    ? engine->compiled->gesture_preflight_button((engine->preflight.stage - waiting_first_take) / 2) : -1;
}
bool preflight_waits_for_mushroom(const pf_engine* engine) {
  return engine->preflight.stage > 0 && engine->preflight.stage % 2 == 1 && gesture_preflight_button(engine) < 0;
}
int active_preflight_step(const pf_engine* engine) {
  const int stage = engine->preflight.stage;
  return stage > waiting_first_take && stage % 2 == 0 ? (stage - waiting_first_take) / 2 : -1;
}
bool mushroom_recovers_capture(const pf_engine* engine) {
  return !engine->preflight.stage && running(engine) && !engine->restart_at_end && engine->compiled && engine->compiled->has_capture();
}
bool live_active(const pf_engine* engine) { return engine->mode == PF_PRACTICE && engine->live_authorized && engine->microphone && engine->profiles[PF_DEFAULT_PROFILE].rack && running(engine); }
void clear_live(pf_engine* engine) {
  engine->live_authorized = false;
  for (auto& profile : engine->profiles) if (profile.rack) profile.rack->reset();
}
bool valid_effect(const pf_effect_definition& effect) {
  if (effect.version != 1) return false;
  if (effect.type == PF_EFFECT_HALL_REVERB) {
    const double wet = effect.parameters.hall_reverb_wet;
    return std::isfinite(wet) && wet >= 0 && wet <= 1;
  }
  if (effect.type == PF_EFFECT_SLAPBACK) {
    const auto& p = effect.parameters.slapback;
    return std::isfinite(p.delay_ms) && p.delay_ms >= 40 && p.delay_ms <= 250 && std::isfinite(p.feedback) && p.feedback >= 0 && p.feedback <= .7 && std::isfinite(p.wet) && p.wet >= 0 && p.wet <= 1;
  }
  if (effect.type == PF_EFFECT_CHORUS) {
    const auto& p = effect.parameters.chorus;
    return std::isfinite(p.rate_hz) && p.rate_hz >= .05 && p.rate_hz <= 5 && std::isfinite(p.depth_ms) && p.depth_ms >= 0 && p.depth_ms <= 9 && std::isfinite(p.base_delay_ms) && p.base_delay_ms >= 10 && p.base_delay_ms <= 40 && std::isfinite(p.wet) && p.wet >= 0 && p.wet <= 1;
  }
  return false;
}
bool same_effect(const pf_effect_definition& left, const pf_effect_definition& right) {
  if (left.type != right.type || left.version != right.version) return false;
  if (left.type == PF_EFFECT_HALL_REVERB) return left.parameters.hall_reverb_wet == right.parameters.hall_reverb_wet;
  if (left.type == PF_EFFECT_CHORUS) {
    const auto& a = left.parameters.chorus; const auto& b = right.parameters.chorus;
    return a.rate_hz == b.rate_hz && a.depth_ms == b.depth_ms && a.base_delay_ms == b.base_delay_ms && a.wet == b.wet;
  }
  const auto& a = left.parameters.slapback; const auto& b = right.parameters.slapback;
  return a.delay_ms == b.delay_ms && a.feedback == b.feedback && a.wet == b.wet;
}
std::unique_ptr<patches::Rack> prepare_rack(double rate, const pf_effect_definition* effects, uint32_t count) {
  std::unique_ptr<patches::Effect> stages[PF_MAX_LIVE_EFFECTS];
  for (uint32_t index = 0; index < count; ++index) {
    if (effects[index].type == PF_EFFECT_SLAPBACK) {
      const auto& p = effects[index].parameters.slapback;
      stages[index] = patches::make_slapback(rate, {p.delay_ms, p.feedback, p.wet});
    } else if (effects[index].type == PF_EFFECT_HALL_REVERB) {
      stages[index] = patches::make_hall_reverb(rate, effects[index].parameters.hall_reverb_wet);
    } else {
      const auto& p = effects[index].parameters.chorus;
      stages[index] = patches::make_chorus(rate, {p.rate_hz, p.depth_ms, p.base_delay_ms, p.wet});
    }
    if (!stages[index]) return nullptr;
  }
  return patches::Rack::create(stages, count);
}
bool disjoint_audio(const float* const* spans, unsigned count, uint32_t frames) {
  const uint64_t bytes = uint64_t(frames) * sizeof(float);
  for (unsigned left = 0; left < count; ++left) {
    if (!spans[left]) continue;
    uintptr_t begin = reinterpret_cast<uintptr_t>(spans[left]);
    if (bytes > std::numeric_limits<uintptr_t>::max() - begin) return false;
    for (unsigned right = 0; right < left; ++right) {
      if (!spans[right]) continue;
      uintptr_t other = reinterpret_cast<uintptr_t>(spans[right]);
      if (bytes && begin < other + bytes && other < begin + bytes) return false;
    }
  }
  return true;
}
bool click_enabled(const pf_engine* engine) {
  if (gesture_preflight_button(engine) >= 0) return false;
  if (engine->mode != PF_PRACTICE) return engine->generic_click;
  if (engine->phase == PF_COUNT_IN) return true;
  return engine->phase == PF_PLAYING && engine->song_click
    && (!engine->compiled || !engine->compiled->in_tail(engine->bar));
}
const Cue& current_cue(const pf_engine* engine, int id) {
  static const Cue none;
  if (!engine->song || !channel(id)) return none;
  int bar = engine->phase == PF_COUNT_IN ? 0 : engine->phase == PF_PLAYING ? engine->bar : -1;
  return bar < 0 ? none : engine->song->cues[bar * PF_CHANNELS + id];
}
double next_bar(const pf_engine* engine) {
  if (engine->last_beat < 0) return engine->clock_beat + 1 + (engine->phase == PF_COUNT_IN ? engine->count_beats : 0);
  if (engine->phase == PF_COUNT_IN) return engine->last_beat + engine->count_remaining;
  return engine->last_beat + 4 - std::max(1, engine->beat) + 1;
}
BeatForecast beat_forecast(const pf_engine* engine) {
  double clock[BT_S_COUNT]; bt_snapshot(engine->tracker, clock);
  const bool active = !engine->finishing_printed_run && running(engine) && clock[BT_S_STARTED];
  return {active ? clock[BT_S_BEAT_ID] + 1 : -1, active ? clock[BT_S_NEXT_BEAT_FRAME] : -1,
    clock[BT_S_FRAME], clock[BT_S_EPOCH], clock[BT_S_REVISION]};
}
void write_beat_prediction(pf_engine* engine, double* event) {
  const int type = int(event[PF_EVENT_TYPE]);
  if (type != PF_BEAT && type != PF_BEAT_PREDICTION) return;
  auto forecast = beat_forecast(engine);
  if (type == PF_BEAT && (forecast.beat_id <= engine->clock_beat || forecast.target_frame <= event[PF_EVENT_FRAME])) {
    forecast.beat_id = forecast.target_frame = -1;
  }
  engine->published_beat_forecast = forecast;
  event[PF_EVENT_NEXT_BEAT_FRAME] = forecast.target_frame;
  event[PF_EVENT_NEXT_BEAT_ID] = forecast.beat_id;
  event[PF_EVENT_CLOCK_EPOCH] = forecast.clock_epoch;
  event[PF_EVENT_CLOCK_REVISION] = forecast.clock_revision;
}
double* emit(pf_engine* engine, int type, double when = -1, int applied = -1, int control = -1, double value = 0, int cue = -1) {
  if (engine->event_count == PF_EVENT_CAPACITY) {
    engine->event_head = (engine->event_head + 1) % PF_EVENT_CAPACITY;
    --engine->event_count; ++engine->event_drops;
  }
  double* event = engine->events[(engine->event_head + engine->event_count++) % PF_EVENT_CAPACITY];
  std::fill(event, event + PF_EVENT_FIELDS, 0);
  event[PF_EVENT_TYPE] = type;
  event[PF_EVENT_SEQUENCE] = ++engine->sequence;
  event[PF_EVENT_FRAME] = when;
  event[PF_EVENT_RATE] = engine->rate;
  event[PF_EVENT_ERROR] = engine->error_code;
  event[PF_EVENT_APPLIED] = applied;
  event[PF_EVENT_CONTROL] = control;
  event[PF_EVENT_VALUE] = value; event[PF_EVENT_CUE] = cue;
  write_beat_prediction(engine, event);
  pf_snapshot(engine, event + PF_EVENT_STATE);
  for (int id = 0; id < PF_CHANNELS; ++id) pf_channel_info(engine, id, event + PF_EVENT_CHANNELS + id * PF_CHANNEL_FIELDS);
  return event;
}
void publish_beat_prediction_if_changed(pf_engine* engine) {
  const auto forecast = beat_forecast(engine);
  const auto& published = engine->published_beat_forecast;
  if (forecast.beat_id == -1 && published.beat_id == -1) return;
  // Suppress numerical roundoff in the prediction for a constant-rate clock.
  constexpr double subframe_tolerance = 1e-4;
  if (forecast.beat_id == published.beat_id && forecast.clock_epoch == published.clock_epoch &&
      std::abs(forecast.target_frame - published.target_frame) < subframe_tolerance) return;
  emit(engine, PF_BEAT_PREDICTION, forecast.observed_frame);
}
void reset_tambourine(pf_engine* engine) {
  engine->tambourine_armed = false;
  if (engine->percussion) engine->percussion->reset();
  if (engine->compiled) engine->compiled->end_external_audition();
}
void cancel_required_tuning(pf_engine* engine) {
  engine->tuning_run.reset();
  if (!engine->required_tuning) return;
  engine->required_tuning = false;
  engine->compiled->discard_tuning_bank();
}
int start_run(pf_engine* engine, const RunRequest& run, int preflight_step, bool reset_events);
int advance_tuning_note(pf_engine* engine) {
  const auto state = engine->tuning->snapshot();
  const bool capturing = engine->compiled && engine->compiled->tuning_bank_configured();
  if (capturing && !engine->compiled->tuning_bank_ready(state.step))
    return fail(engine, PF_NO_SAMPLE, "Sing the selected target steadily before locking its note");
  if (!engine->tuning->confirm(state.commandRevision))
    return fail(engine, PF_INVALID_PROGRAM, "Invalid tuner command or scale selection");
  if (capturing && !engine->compiled->lock_tuning_note(state.step, state.targets[state.step].midi))
    return fail(engine, PF_ACTION_FAILED);
  if (engine->required_tuning) {
    if (state.step + 1 == state.targetCount) {
      engine->required_tuning = false;
      engine->tuning->close();
      if (engine->tuning_run) {
        engine->tuning_complete = true;
        emit(engine, PF_STATE, engine->processed);
      }
    } else engine->tuning->cue();
  }
  return accepted(engine);
}
void silence(pf_engine* engine, int reason = 3, bool keep_preflight = false, bool finish_printed = false) {
  if (!keep_preflight) engine->preflight = {};
  engine->bar_jump.reset();
  engine->jump_on_crossing.reset();
  bt_cancel_pedal_tempo(engine->tracker);
  engine->pedal_tempo_beat = -1;
  engine->restart_at_end = false;
  cancel_required_tuning(engine);
  if (engine->tuning) engine->tuning->close();
  reset_tambourine(engine);
  engine->cue_button_held = false;
  if (engine->compiled) engine->compiled->stop(finish_printed);
  engine->finishing_printed_run = finish_printed && engine->compiled && engine->compiled->printed_tail_frames();
  clear_live(engine);
  sq_stop(engine->sequencer);
  for (int id = 0; id < PF_CHANNELS; ++id) {
    engine->pending[id].present = false;
    engine->resume[id] = -1;
    engine->used[id] = false;
    engine->tap_position[id] = 0;
  }
  st_stop_all_recordings(engine->sampler, reason);
  st_stop_all_voices(engine->sampler);
  engine->click_start = -infinity;
}
int sample_result(pf_engine* engine, int result) { return result < 0 ? fail(engine, PF_ACTION_FAILED, st_error(engine->sampler)) : result; }
int sequence_result(pf_engine* engine, int result) { return result < 0 ? fail(engine, PF_ACTION_FAILED, sq_error(engine->sequencer)) : result; }
int execute(pf_engine* engine, int id, const Cue& cue, double when) {
  if (engine->profiles[PF_DEFAULT_PROFILE].count && (cue.kind == PF_ARM || cue.kind == PF_COMMIT_ARM)) return fail(engine, PF_CAPTURE_EFFECTS_UNAVAILABLE);
  switch (cue.kind) {
    case PF_ARM:
      if (sample_result(engine, st_start(engine->sampler, id, when, 0)) < 0) return -1;
      engine->suppressed[id] = false;
      break;
    case PF_COMMIT:
    case PF_COMMIT_ARM: {
      int committed = st_stop(engine->sampler, id, when, 3);
      if (sample_result(engine, committed) < 0) return -1;
      if (committed) {
        if (sample_result(engine, st_trigger(engine->sampler, id, std::ceil(when), 1, ST_LOOP, -1, -1)) < 0) return -1;
        engine->suppressed[id] = false;
      }
      if (cue.kind == PF_COMMIT_ARM && sample_result(engine, st_start(engine->sampler, id, when, 1)) < 0) return -1;
      break;
    }
    case PF_STOP:
      sq_silence(engine->sequencer, id);
      engine->suppressed[id] = true;
      break;
    case PF_PLAY:
      if (sample_result(engine, st_trigger(engine->sampler, id, std::ceil(when), 1, ST_LOOP, -1, -1)) < 0) return -1;
      engine->suppressed[id] = false;
      break;
    default: return fail(engine, PF_UNSUPPORTED_CUE);
  }
  return 0;
}
int tempo_hit(pf_engine* engine, int hint, int source, bool pedal = false, double pressed_frame = -1) {
  if (engine->mode != PF_PRACTICE || !running(engine)) return PF_TEMPO_REJECTED;
  if (!pedal && engine->tempo_info[PF_TEMPO_COUNT] && engine->tempo_epoch == engine->epoch && engine->tempo_info[PF_TEMPO_FRAME] == engine->processed) return PF_OK;
  double clock[BT_S_COUNT];
  int estimated = 0;
  double bpm = engine->bpm;
  if (pedal) {
    bt_snapshot(engine->tracker, clock);
    const int counts_per_tempo_boundary = engine->beats_per_bar == 6 ? 3 : engine->beats_per_bar;
    const double boundary = engine->beat < 1
      ? clock[BT_S_BEAT_ID] + 1
      : engine->last_beat + counts_per_tempo_boundary - (engine->beat - 1) % counts_per_tempo_boundary;
    double estimate = 0;
    const int result = bt_pedal_tempo_hit(engine->tracker, pressed_frame < 0 ? engine->processed : pressed_frame, boundary, &estimate);
    if (result != BT_OK) return PF_TEMPO_REJECTED;
    if (estimate < 0) return PF_OK;
    if (estimate > 0) {
      estimated = 1;
      bpm = estimate;
      engine->pedal_tempo_beat = boundary;
    }
  } else {
    if (bt_tempo_hit(engine->tracker, engine->processed, &estimated) != BT_OK) return PF_TEMPO_REJECTED;
    bt_snapshot(engine->tracker, clock);
    bpm = clock[BT_S_BPM];
    if (engine->compiled) engine->compiled->tempo_changed(engine->processed, engine->bpm, bpm);
    engine->bpm = bpm;
  }
  ++engine->tempo_info[PF_TEMPO_COUNT]; engine->tempo_info[PF_TEMPO_FRAME] = engine->processed;
  engine->tempo_info[PF_TEMPO_HINT] = hint; engine->tempo_info[PF_TEMPO_SOURCE] = source;
  engine->tempo_info[PF_TEMPO_ESTIMATED] = estimated; engine->tempo_info[PF_TEMPO_BPM] = bpm;
  engine->tempo_epoch = engine->epoch;
  emit(engine, PF_TEMPO_HIT, engine->processed, estimated, source, hint);
  return PF_OK;
}
bool can_dial_bar(const pf_engine* engine) {
  return engine->mode == PF_PRACTICE && engine->compiled && engine->phase == PF_PLAYING
    && !engine->preflight.stage && engine->bar >= engine->start && engine->bar <= engine->end;
}
int nearest_transport_count(const pf_engine* engine) {
  double clock[BT_S_COUNT];
  bt_snapshot(engine->tracker, clock);
  const int last = (engine->end - engine->start + 1) * engine->beats_per_bar - 1;
  return std::clamp(engine->position + (clock[BT_S_PHASE] >= .5 ? 1 : 0), 0, last);
}
void finish_bar_jump(pf_engine* engine, const performance_input::BarJumpRelease& release) {
  if (!can_dial_bar(engine)) return;
  if (!release.target) {
    if (!release.armed)
      tempo_hit(engine, 0, 0, true, release.pressed_frame);
    return;
  }
  pf_flush(engine);
  if (!can_dial_bar(engine)) return;
  if (engine->compiled->has_capture()) {
    fail(engine, PF_CAPTURE_BUSY);
    return;
  }
  if (bt_rephase_now(engine->tracker) != BT_OK) {
    fail(engine, PF_ACTION_FAILED);
    return;
  }
  engine->pedal_tempo_beat = -1;
  engine->jump_on_crossing = release.target;
  pf_flush(engine);
}
int chart_tempo_hit(void* context, int hint) { return tempo_hit(static_cast<pf_engine*>(context), hint, 1); }
int press(pf_engine* engine, int id) {
  if (engine->compiled) {
    int result = engine->compiled->press(id, engine->processed, engine->bpm, engine->microphone);
    if (result != PF_OK) return fail(engine, result);
    engine->selected = id;
    return 0;
  }
  engine->selected = id;
  const Cue& cue = current_cue(engine, id);
  if (engine->profiles[PF_DEFAULT_PROFILE].count && (cue.kind == PF_ARM || cue.kind == PF_COMMIT_ARM)) return fail(engine, PF_CAPTURE_EFFECTS_UNAVAILABLE);
  if (cue.kind == PF_NONE) return 0;
  if (cue.kind == PF_UNSUPPORTED) return fail(engine, PF_UNSUPPORTED_CUE);
  if (cue.kind == PF_TAP) {
    if (!st_has(engine->sampler, id, -1)) return fail(engine, PF_NO_SAMPLE);
    int variant = cue.variant >= 0 && st_has(engine->sampler, id, cue.variant) ? cue.variant : -1;
    if (variant < 0 && st_slice_count(engine->sampler, id, -1) > 0) return fail(engine, PF_PATTERN_REQUIRED);
    int count = st_slice_count(engine->sampler, id, variant);
    int slice = count > 0 ? engine->tap_position[id] : -1;
    if (slice >= 0 && !st_has_slice(engine->sampler, id, slice, variant)) return fail(engine, PF_MISSING_HIT);
    if (st_is_looping(engine->sampler, id)) engine->resume[id] = next_bar(engine);
    sq_silence(engine->sequencer, id);
    if (sample_result(engine, st_trigger(engine->sampler, id, engine->processed, 1, slice < 0 ? ST_TRIM_START : 0, slice, variant)) < 0) return -1;
    engine->used[id] = true;
    if (slice >= 0) engine->tap_position[id] = (slice + 1) % count;
    return 0;
  }
  if (cue.kind == PF_STOP || cue.kind == PF_PLAY || cue.kind == PF_COMMIT || cue.kind == PF_COMMIT_ARM) engine->resume[id] = -1;
  double target = cue.timing == PF_BAR ? next_bar(engine) : engine->clock_beat;
  Pending& previous = engine->pending[id];
  if (previous.present && previous.cue.kind == cue.kind && previous.target == target) return 0;
  if (cue.kind == PF_ARM || cue.kind == PF_COMMIT_ARM) {
    if (!engine->microphone) return fail(engine, PF_MICROPHONE_REQUIRED);
    if (cue.kind == PF_COMMIT_ARM && !recording(engine, id)) return fail(engine, PF_NO_RECORDING);
    double expected[ST_HITS];
    for (int hit = 0; hit < cue.hits; ++hit) expected[hit] = std::floor(cue.positions[hit] * engine->rate * 60 / engine->bpm + 0.5);
    int hits = cue.capture == PF_SPARSE ? cue.hits : 0;
    double radius = hits ? std::floor(cue.radius * engine->rate * 60 / engine->bpm + 0.5) : 0;
    if (sample_result(engine, st_prepare(engine->sampler, id, cue.kind == PF_COMMIT_ARM, engine->max_seconds, cue.variant, expected, hits, radius)) < 0) return -1;
  } else if (cue.kind == PF_COMMIT && !recording(engine, id)) return fail(engine, PF_NO_RECORDING);
  else if (cue.kind == PF_PLAY && !st_has(engine->sampler, id, -1)) return fail(engine, PF_NO_SAMPLE);
  if (previous.present && previous.cue.kind == PF_COMMIT_ARM && cue.kind != PF_COMMIT_ARM) st_cancel_next(engine->sampler, id);
  if (cue.timing == PF_BAR) { previous.present = true; previous.cue = cue; previous.target = target; }
  else { previous.present = false; if (execute(engine, id, cue, engine->processed) < 0) return -1; }
  engine->used[id] = true;
  return 0;
}
void queue_tracker(pf_engine* engine, const double* event) {
  if (engine->telemetry_count == telemetry_capacity) {
    engine->telemetry_head = (engine->telemetry_head + 1) % telemetry_capacity;
    --engine->telemetry_count; ++engine->telemetry_drops;
  }
  double* destination = engine->telemetry[(engine->telemetry_head + engine->telemetry_count++) % telemetry_capacity];
  std::copy(event, event + BT_E_COUNT, destination);
}
void render_voice(pf_engine* engine, uint32_t profile, const float* input, float* left, float* right, uint32_t frames) {
  auto& rack = *engine->profiles[profile].rack;
  for (uint32_t index = 0; index < frames; ++index) {
    float value = input && std::isfinite(input[index]) ? input[index] : 0;
    const auto processed = rack.process({value, value});
    const auto output = engine->compiled ? engine->compiled->voice_monitor(profile, processed) : processed;
    if (left) left[index] += output.left;
    if (right) right[index] += output.right;
  }
}
void advance_vocal_preflight(pf_engine* engine, double frame) {
  const int next_step = engine->compiled->first_missing_preflight_step();
  silence(engine, 3, true);
  engine->preflight.stage = next_step < 0 ? PF_PREFLIGHT_AWAITING_START : waiting_first_take + 2 * next_step;
  engine->preflight.held = 0;
  engine->phase = PF_IDLE;
  emit(engine, PF_STATE, frame);
}
void render_segment(pf_engine* engine, const float* input, float* left, float* right, float* live_left, float* live_right, float* click_out, unsigned count, double start) {
  if (!count) return;
  if (engine->compiled && engine->profiles[PF_DEFAULT_PROFILE].rack) {
    engine->compiled->render(input, left, right, live_left, live_right, count, start, engine->bpm, live_active(engine), *engine->profiles[PF_DEFAULT_PROFILE].rack, *engine->profiles[PF_BACKUP_PROFILE].rack);
    engine->compiled->publish_cue_entries(engine->end);
    if (gesture_preflight_button(engine) >= 0 && engine->preflight.stage % 2 == 0
      && engine->compiled->preflight_ready(active_preflight_step(engine))) advance_vocal_preflight(engine, start + count);
    if (engine->compiled->error() != PF_OK) {
      int error = engine->compiled->error(); engine->compiled->clear_error();
      if (error != PF_LOOP_MISMATCH) {
        engine->phase = PF_IDLE; engine->count_remaining = 0;
        if (engine->preflight.stage) silence(engine); else clear_live(engine);
      }
      fail(engine, error); emit(engine, PF_FAULT, start + count);
    }
  }
  else if (live_active(engine)) render_voice(engine, PF_DEFAULT_PROFILE, input, live_left, live_right, count);
  if (engine->mode != PF_TRACKER && !engine->compiled) {
    uint32_t limited = st_capture(engine->sampler, input, count, start);
    if (engine->mode == PF_PRACTICE && engine->phase == PF_PLAYING) {
      for (int id = 0; id < PF_CHANNELS; ++id) if (limited & (uint32_t(1) << id)) {
        double slot[ST_SLOT_FIELDS]; st_slot_info(engine->sampler, id, 0, slot);
        sq_cancel_recording(engine->sequencer, id);
        st_trigger(engine->sampler, id, slot[ST_SLOT_START] + slot[ST_SLOT_FRAMES], 1, ST_LOOP, -1, -1);
      }
    }
  }
  const bool vocal_count = engine->preflight.held != 0;
  if (vocal_count || click_enabled(engine)) {
    const double vocal_beat_frames = vocal_count ? engine->rate * 60 / engine->preflight.run.bpm : 0;
    for (unsigned index = 0; index < count; ++index) {
      double age = start + index - engine->click_start;
      bool accent = engine->click_accent;
      if (vocal_count) {
        const double elapsed = start + index - engine->preflight.hold_frame;
        const double beat = std::floor(elapsed / vocal_beat_frames);
        if (beat < 0 || beat >= engine->beats_per_bar) continue;
        age = elapsed - beat * vocal_beat_frames;
        accent = beat == 0;
      }
      if (age < 0 || age >= engine->click_length - 1) continue;
      const float* click = engine->clicks[accent];
      unsigned base = unsigned(std::floor(age));
      double value = (click[base] + (age - base) * (click[base + 1] - click[base])) * engine->click_gain;
      if (click_out) click_out[index] = float(click_out[index] + value);
      else {
        if (left) left[index] = float(left[index] + value);
        if (right) right[index] = float(right[index] + value);
      }
    }
  }
  if (engine->mode != PF_TRACKER) st_render(engine->sampler, left, right, count, start);
  if (engine->tambourine_armed && engine->percussion && engine->percussion->active()) {
    for (unsigned index = 0; index < count; ++index) {
      const auto sample = engine->percussion->next();
      if (left) left[index] += sample.left;
      if (right) right[index] += sample.right;
    }
  }
  engine->processed = std::max(engine->processed, start + count);
}
int clock_command(pf_engine* engine, int type, double value, double when, double sequence, double epoch) {
  if (!engine || !frame(when) || !integer(sequence) || sequence < 0 || !integer(epoch) || epoch < 0) return BT_INVALID;
  for (const ClockCommand& command : engine->commands) if (command.present && command.client == sequence && command.epoch == epoch) {
    return bt_command(engine->tracker, type, value, when, command.native, epoch);
  }
  if (sequence <= engine->client_sequence) return BT_OUT_OF_ORDER;
  double native = std::max(engine->clock_sequence + 1, sequence);
  if (!integer(native)) return BT_INVALID;
  int result = bt_command(engine->tracker, type, value, when, native, epoch);
  if (result == BT_OK || result == BT_DUPLICATE) {
    engine->clock_sequence = native; engine->client_sequence = sequence;
    engine->commands[engine->command_cursor++ % 64] = {true, sequence, epoch, native};
  }
  return result;
}
void reset_epoch(pf_engine* engine, double epoch, double beat_id) {
  engine->epoch = epoch;
  engine->phase = PF_IDLE;
  engine->count_remaining = 0;
  sq_reset(engine->sequencer, beat_id);
  silence(engine, 4);
  engine->clock_beat = beat_id; engine->click_origin = beat_id;
  engine->telemetry_head = engine->telemetry_count = 0;
}
int start_run(pf_engine* engine, const RunRequest& run, int preflight_step, bool reset_events) {
  double snapshot[BT_S_COUNT]; bt_snapshot(engine->tracker, snapshot);
  double sequence = engine->clock_sequence + 1;
  if (bt_command(engine->tracker, BT_SELECT_MANUAL, 0, snapshot[BT_S_FRAME], sequence, snapshot[BT_S_EPOCH]) != BT_OK) return fail(engine, PF_INVALID_START);
  engine->clock_sequence = sequence;
  if (bt_command(engine->tracker, BT_APPLY_BPM, run.bpm, snapshot[BT_S_FRAME], ++engine->clock_sequence, snapshot[BT_S_EPOCH]) != BT_OK) return fail(engine, PF_INVALID_START);
  engine->tempo_epoch = -1;
  engine->bpm = run.bpm; engine->start = run.start; engine->end = run.end; engine->loop = run.loop; engine->automatic = run.automatic;
  if (reset_events) { engine->event_head = engine->event_count = 0; engine->sequence = 0; }
  engine->count_beats = run.count * engine->beats_per_bar; engine->count_elapsed = 0; engine->count_remaining = engine->count_beats; engine->position = -1;
  engine->phase = run.count ? PF_COUNT_IN : PF_PLAYING; engine->bar = engine->beat = -1; engine->last_beat = engine->run_epoch = -1;
  engine->error_code = PF_OK; engine->error = ""; engine->trigger_count = 0;
  silence(engine, 3, preflight_step >= 0);
  ++engine->light_run;
  for (bool& suppressed : engine->suppressed) suppressed = false;
  engine->live_authorized = engine->mode == PF_PRACTICE && engine->microphone && bool(engine->profiles[PF_DEFAULT_PROFILE].rack);
  if (engine->compiled) engine->compiled->start(run.start, engine->count_beats, engine->processed, run.bpm, run.end, preflight_step);
  emit(engine, PF_STATE);
  return PF_OK;
}
}

extern "C" {
const char* pf_message(int code) {
  switch (code) {
    case PF_OK: return "";
    case PF_CLOCK_RESTARTED: return "The audio clock restarted. Start a fresh run.";
    case PF_MISSED_BEAT: return "The audio clock missed a beat. Start a fresh run.";
    case PF_ACTION_FAILED: return "Audio action failed";
    case PF_MICROPHONE_REQUIRED: return "Enable the microphone before recording";
    case PF_NO_RECORDING: return "This channel has no recording to commit";
    case PF_NO_SAMPLE: return "Capture or load a sample before playing this channel";
    case PF_PATTERN_REQUIRED: return "Capture this hit pattern before playing its chart cue.";
    case PF_MISSING_HIT: return "Recorded hit is missing. Record this channel again near its charted beats.";
    case PF_UNSUPPORTED_CUE: return "Unsupported chart cue";
    case PF_INVALID_COMMAND_ID: return "Command ID must be a nonempty string of at most 200 characters";
    case PF_COMMAND_CONFLICT: return "Command ID was already used for another control";
    case PF_INVALID_KNOB: return "Rotation must be a finite signed relative value";
    case PF_INVALID_CHANNEL: return "Unknown channel";
    case PF_INVALID_START: return "Invalid practice start options";
    case PF_ALLOCATION_FAILED: return "Could not allocate performance program";
    case PF_INVALID_PROGRAM: return "Invalid performance program";
    case PF_INVALID_EFFECTS: return "Invalid live effects configuration";
    case PF_CAPTURE_EFFECTS_UNAVAILABLE: return "Sample capture with effects is not available in this build. Bypass effects to record samples.";
    case PF_CAPTURE_BUSY: return "A capture is armed or recording. Finish it first.";
    case PF_TAKE_UNAVAILABLE: return "No reusable take bank is available. Wait for playback tails, or stop and prepare effects before recapturing after a venue edit.";
    case PF_INVALID_INPUT: return "Invalid identified input or producer state";
    case PF_STALE_INPUT: return "Identified input lease, generation or sequence is stale";
    case PF_CUE_AMBIGUOUS: return "Two cues are equally near this press; no action was applied.";
    case PF_LOOP_MISMATCH: return "The captured period or phase does not match its declared phrase; the previous take is preserved.";
    case PF_TEMPO_REJECTED: return "Tempo hits require active practice and a valid tap interval; playback was not changed.";
    case PF_CUE_LATE: return "The cue's execution boundary has already passed.";
    default: return "Unknown performance error";
  }
}
uint32_t pf_abi_version(void) { return PF_ABI_VERSION; }
pf_engine* pf_create(double rate, int mode, int voices, double seconds, int beats_per_bar) {
  if (!std::isfinite(rate) || rate < ST_MIN_SAMPLE_RATE || rate > ST_MAX_SAMPLE_RATE || mode < PF_TRACKER || mode > PF_PRACTICE) return nullptr;
  if (beats_per_bar < 1 || (mode == PF_PRACTICE && beats_per_bar != 4 && beats_per_bar != 6)) return nullptr;
  pf_engine* engine = new (std::nothrow) pf_engine;
  if (!engine) return nullptr;
  engine->rate = rate; engine->mode = mode; engine->beats_per_bar = beats_per_bar; engine->max_seconds = seconds;
  engine->tuning.reset(new (std::nothrow) tuner::Engine(rate));
  engine->tracker = bt_create(rate);
  engine->sampler = st_create(rate, voices, 8, seconds);
  if (engine->sampler) engine->sequencer = sq_create(engine->sampler, beats_per_bar);
  engine->song = new (std::nothrow) Song;
  if (engine->song) engine->song->cues = new (std::nothrow) Cue[8];
  engine->click_length = int(std::ceil(rate * 0.012)) + 1;
  for (int accent = 0; accent < 2; ++accent) {
    engine->clicks[accent] = new (std::nothrow) float[engine->click_length];
    if (!engine->clicks[accent]) continue;
    double frequency = accent ? 2100 : 1400, gain = accent ? 0.12 : 0.08;
    for (int index = 0; index < engine->click_length - 1; ++index) {
      double time = index / rate;
      engine->clicks[accent][index] = float(gain * std::cos(2 * std::acos(-1.0) * frequency * time) * std::exp(-time / 0.002) * (1 - double(index) / (engine->click_length - 1)));
    }
    engine->clicks[accent][engine->click_length - 1] = 0;
  }
  if (!engine->inputs.ready() || !engine->tuning || !engine->tracker || !engine->sampler || !engine->sequencer || !engine->song || !engine->song->cues || !engine->clicks[0] || !engine->clicks[1]) { pf_destroy(engine); return nullptr; }
  return engine;
}
void pf_destroy(pf_engine* engine) {
  if (!engine) return;
  sq_destroy(engine->sequencer); st_destroy(engine->sampler); bt_destroy(engine->tracker);
  delete engine->song; delete[] engine->clicks[0]; delete[] engine->clicks[1]; delete engine;
}
const char* pf_error(const pf_engine* engine) { return engine ? engine->error : "Could not allocate performance engine"; }
bt_tracker* pf_tracker(pf_engine* engine) { return engine ? engine->tracker : nullptr; }
st_engine* pf_sampler(pf_engine* engine) { return engine ? engine->sampler : nullptr; }
sq_engine* pf_sequencer(pf_engine* engine) { return engine ? engine->sequencer : nullptr; }
int pf_clock_command(pf_engine* engine, int type, double value, double when, double sequence, double epoch) { return clock_command(engine, type, value, when, sequence, epoch); }
int pf_configure(pf_engine* engine, double bpm, int beats, int bars, int end, int length,
  const double* events, int event_count, const double* cues, int cue_count, const double* playback, int playback_count) {
  if (!engine) return -1;
  if (engine->phase == PF_PLAYING || engine->phase == PF_COUNT_IN) return fail(engine, PF_INVALID_PROGRAM, "Stop before configuring a song");
  if (!engine->inputs.replaceable()) return fail(engine, PF_INVALID_INPUT, "Input generation exhausted; recreate engine");
  if (!std::isfinite(bpm) || bpm < 40 || bpm > 240 || beats != 4 || bars < 1 || bars > PF_MAX_BARS || end < 1 || end > bars || length < 1 || event_count < 0 || event_count > PF_MAX_EVENTS || cue_count < 0 || cue_count > (bars + 1) * 4 || playback_count < 0 || playback_count > PF_MAX_EVENTS || (event_count && !events) || (cue_count && !cues) || (playback_count && !playback)) return fail(engine, PF_INVALID_PROGRAM);
  for (int index = 0; index < event_count; ++index) {
    const double* item = events + index * 3;
    if (!integer(item[0]) || item[0] < 0 || item[0] >= length || !numeric_channel(item[1]) || !std::isfinite(item[2]) || item[2] < 0) return fail(engine, PF_INVALID_PROGRAM);
  }
  for (int index = 0; index < cue_count; ++index) {
    const double* item = cues + index * PF_CUE_FIELDS;
    for (int field = PF_CUE_BAR; field <= PF_CUE_HITS; ++field) if (!integer(item[field])) return fail(engine, PF_INVALID_PROGRAM);
    if (item[PF_CUE_BAR] < 0 || item[PF_CUE_BAR] > bars || !numeric_channel(item[PF_CUE_CHANNEL]) || item[PF_CUE_KIND] < PF_NONE || item[PF_CUE_KIND] > PF_PLAY || item[PF_CUE_TIMING] < PF_NOW || item[PF_CUE_TIMING] > PF_BAR || item[PF_CUE_CAPTURE] < PF_CONTINUOUS || item[PF_CUE_CAPTURE] > PF_WHOLE_BAR || item[PF_CUE_VARIANT] < -1 || item[PF_CUE_VARIANT] >= ST_VARIANTS || item[PF_CUE_HITS] < 0 || item[PF_CUE_HITS] > ST_HITS) return fail(engine, PF_INVALID_PROGRAM);
    int hits = int(item[PF_CUE_HITS]);
    if (item[PF_CUE_CAPTURE] == PF_SPARSE && (!hits || !std::isfinite(item[PF_CUE_RADIUS]) || item[PF_CUE_RADIUS] <= 0)) return fail(engine, PF_INVALID_PROGRAM);
    for (int hit = 0; hit < hits; ++hit) if (!std::isfinite(item[PF_CUE_POSITIONS + hit]) || item[PF_CUE_POSITIONS + hit] < 0 || (hit && item[PF_CUE_POSITIONS + hit] <= item[PF_CUE_POSITIONS + hit - 1])) return fail(engine, PF_INVALID_PROGRAM);
  }
  for (int index = 0; index < playback_count; ++index) {
    const double* item = playback + index * 3;
    if (!integer(item[0]) || item[0] < 1 || item[0] > bars || !numeric_channel(item[1]) || !integer(item[2]) || item[2] < 0 || item[2] >= ST_VARIANTS) return fail(engine, PF_INVALID_PROGRAM);
  }
  Song* song = new (std::nothrow) Song;
  if (!song) return fail(engine, PF_ALLOCATION_FAILED);
  song->bars = bars; song->end = end; song->length = length;
  song->cues = new (std::nothrow) Cue[(bars + 1) * 4];
  if (event_count) song->events = new (std::nothrow) ProgramEvent[event_count];
  if (playback_count) song->playback = new (std::nothrow) Playback[playback_count];
  if (!song->cues || (event_count && !song->events) || (playback_count && !song->playback)) { delete song; return fail(engine, PF_ALLOCATION_FAILED); }
  song->event_count = event_count; song->playback_count = playback_count;
  for (int index = 0; index < event_count; ++index) song->events[index] = {int(events[index * 3]), int(events[index * 3 + 1]), events[index * 3 + 2]};
  for (int index = 0; index < playback_count; ++index) song->playback[index] = {int(playback[index * 3]), int(playback[index * 3 + 1]), int(playback[index * 3 + 2])};
  for (int index = 0; index < cue_count; ++index) {
    const double* item = cues + index * PF_CUE_FIELDS;
    Cue& cue = song->cues[int(item[PF_CUE_BAR]) * 4 + int(item[PF_CUE_CHANNEL])];
    cue.kind = int(item[PF_CUE_KIND]); cue.timing = int(item[PF_CUE_TIMING]); cue.capture = int(item[PF_CUE_CAPTURE]); cue.variant = int(item[PF_CUE_VARIANT]); cue.hits = int(item[PF_CUE_HITS]); cue.radius = item[PF_CUE_RADIUS];
    std::copy(item + PF_CUE_POSITIONS, item + PF_CUE_POSITIONS + cue.hits, cue.positions);
  }
  if (engine->required_tuning) {
    cancel_required_tuning(engine);
    engine->tuning->close();
  }
  if (engine->preflight.stage) silence(engine);
  reset_tambourine(engine);
  engine->compiled.reset();
  engine->tuning_complete = false;
  performance_input::Binding unbound[PF_INPUT_SWITCHES]; engine->inputs.replace(unbound);
  delete engine->song; engine->song = song; engine->bpm = bpm; engine->end = end; engine->beats_per_bar = beats;
  engine->error_code = PF_OK; engine->error = "";
  return 0;
}
int pf_configure_compiled(pf_engine* engine, const double* data, uint32_t fields) {
  if (!engine || engine->mode != PF_PRACTICE || running(engine)) return fail(engine, PF_INVALID_PROGRAM, "Stop before loading a compiled song");
  if (!engine->inputs.replaceable()) return fail(engine, PF_INVALID_INPUT, "Input generation exhausted; recreate engine");
  auto identity = engine->profiles[PF_DEFAULT_PROFILE].rack ? nullptr : patches::Rack::create(nullptr, 0);
  const patches::Rack* definition = engine->profiles[PF_DEFAULT_PROFILE].rack ? engine->profiles[PF_DEFAULT_PROFILE].rack.get() : identity.get();
  if (!definition) return fail(engine, PF_ALLOCATION_FAILED);
  const patches::Rack* definitions[PF_VOICE_PROFILES]; uint32_t revisions[PF_VOICE_PROFILES];
  for (int voice = 0; voice < PF_VOICE_PROFILES; ++voice) {
    definitions[voice] = engine->profiles[voice].rack ? engine->profiles[voice].rack.get() : definition;
    revisions[voice] = engine->profiles[voice].rack ? engine->profiles[voice].revision : engine->profiles[PF_DEFAULT_PROFILE].revision;
  }
  auto prepared = compiled::Program::create(data, fields, engine->rate, definitions, revisions);
  auto backup = engine->profiles[PF_BACKUP_PROFILE].rack ? nullptr : patches::Rack::create(nullptr, 0);
  if (!engine->profiles[PF_BACKUP_PROFILE].rack && !backup) return fail(engine, PF_ALLOCATION_FAILED);
  if (!prepared) return fail(engine, PF_INVALID_PROGRAM, "Invalid compiled song or insufficient prepared resources");
  auto song = std::unique_ptr<Song>(new (std::nothrow) Song);
  if (!song) return fail(engine, PF_ALLOCATION_FAILED);
  song->bars = prepared->bars(); song->end = prepared->end_bar(); song->length = prepared->beats_per_bar();
  song->cues = new (std::nothrow) Cue[(song->bars + 1) * PF_CHANNELS];
  if (!song->cues) return fail(engine, PF_ALLOCATION_FAILED);
  silence(engine);
  if (prepared->has_external_samples() && !engine->percussion)
    engine->percussion = patches::ShakePercussion::create(engine->rate);
  if (identity) engine->profiles[PF_DEFAULT_PROFILE].rack = std::move(identity);
  if (backup) engine->profiles[PF_BACKUP_PROFILE].rack = std::move(backup);
  prepared->tempo_handler(engine, chart_tempo_hit);
  prepared->jiggle_thresholds(engine->jiggle_travel, engine->jiggle_reversal);
  engine->beats_per_bar = prepared->beats_per_bar(); engine->bpm = prepared->initial_bpm(); engine->end = prepared->end_bar();
  engine->inputs.replace(prepared->input_bindings());
  delete engine->song; engine->song = song.release(); engine->compiled = std::move(prepared);
  engine->tuning_complete = false;
  engine->compiled->observe(engine, [](void* context, double when) {
    auto* owner = static_cast<pf_engine*>(context);
    owner->processed = std::max(owner->processed, when);
    emit(owner, PF_STATE, when);
  });
  engine->compiled->cue_entries(engine, [](void* context, double observed_frame, double cue_frame, int button, int cue) {
    auto* owner = static_cast<pf_engine*>(context);
    emit(owner, PF_CUE_ENTER, observed_frame, -1, button, cue_frame, cue)[PF_EVENT_ERROR] = PF_OK;
  });
  engine->compiled->outcomes(engine, [](void* context, double when, int button, int cue, int error) {
    auto* owner = static_cast<pf_engine*>(context);
    int previous_code = owner->error_code; const char* previous_message = owner->error;
    fail(owner, error); emit(owner, PF_CONTROL, when, error == PF_OK, button, 0, cue);
    owner->error_code = previous_code; owner->error = previous_message;
  });
  engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_load_compiled_bytes(pf_engine* engine, const uint8_t* data, uint32_t bytes) {
  if (!data || bytes % 8 || bytes / 8 < PF_COMPILED_HEADER_FIELDS || bytes / 8 > 200000) return fail(engine, PF_INVALID_PROGRAM);
  auto values = std::unique_ptr<double[]>(new (std::nothrow) double[bytes / 8]);
  if (!values) return fail(engine, PF_ALLOCATION_FAILED);
  for (uint32_t index = 0; index < bytes / 8; ++index) {
    uint64_t bits = 0;
    for (unsigned byte = 0; byte < 8; ++byte) bits |= uint64_t(data[index * 8 + byte]) << (byte * 8);
    std::memcpy(values.get() + index, &bits, sizeof(double));
  }
  return pf_configure_compiled(engine, values.get(), bytes / 8);
}
int pf_prepare_tuning_bank(pf_engine* engine, uint32_t profile, const double* slots, uint32_t count,
  uint32_t clip_frames, uint32_t stable_frames, double confidence, double tolerance_cents) {
  if (!engine || !engine->compiled || running(engine) || engine->required_tuning || engine->tuning->snapshot().step != 0
    || count != engine->tuning->snapshot().targetCount) return fail(engine, PF_INVALID_PROGRAM, "Select a scale and matching ordered note slots while stopped");
  if (!engine->compiled->prepare_tuning_bank(profile, slots, count, clip_frames, stable_frames, confidence, tolerance_cents))
    return fail(engine, PF_INVALID_PROGRAM, "Invalid tuning bank preparation");
  engine->tuning_complete = false;
  return accepted(engine);
}
int pf_begin_tuning_bank(pf_engine* engine, uint32_t profile, const double* slots, uint32_t count,
  int root, int scale) {
  if (!engine || !engine->compiled || running(engine) || engine->required_tuning || tuner_waits_for_mushroom(engine) || engine->preflight.stage)
    return fail(engine, PF_INVALID_PROGRAM, "Begin a tuning bank while stopped");
  if (!engine->microphone) return fail(engine, PF_MICROPHONE_REQUIRED);
  const auto target_scale = static_cast<tuner::Scale>(scale);
  if (root < 0 || root > 115 || (target_scale != tuner::Scale::Major && target_scale != tuner::Scale::NaturalMinor
      && target_scale != tuner::Scale::Chromatic) || count != (target_scale == tuner::Scale::Chromatic ? 13u : 8u))
    return fail(engine, PF_INVALID_PROGRAM, "Select a valid scale and matching ordered note slots");
  // Leave enough revisions for configure, listening, and every reference and lock.
  if (engine->tuning->snapshot().commandRevision > std::numeric_limits<uint32_t>::max() - 2 * count - 3)
    return fail(engine, PF_COMMAND_CONFLICT);
  const uint32_t clip_frames = std::ceil(engine->rate * .25);
  const uint32_t stable_frames = std::ceil(engine->rate * .15);
  if (!engine->compiled->prepare_tuning_bank(profile, slots, count, clip_frames, stable_frames, .9, 35))
    return fail(engine, PF_INVALID_PROGRAM, "Invalid tuning bank preparation");
  engine->tuning->configure(root, target_scale);
  engine->tuning->setListening(true, engine->tuning_run.has_value());
  engine->tuning->cue();
  engine->required_tuning = true;
  engine->tuning_complete = false;
  if (engine->phase == PF_ENDED) engine->phase = PF_IDLE;
  accepted(engine);
  emit(engine, PF_STATE, engine->processed);
  return 0;
}
void pf_tuning_bank_info(const pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + 32, 0);
  if (engine && engine->compiled) engine->compiled->tuning_bank_info(out);
}
int pf_set_bend_parameters(pf_engine* engine, double velocity_per_semitone, double stale_ms) {
  if (!engine || !engine->compiled || running(engine)) return fail(engine, PF_INVALID_PROGRAM);
  return engine->compiled->set_bend_parameters(velocity_per_semitone, stale_ms) ? accepted(engine) : fail(engine, PF_INVALID_KNOB);
}
int pf_prepare_external_wav(pf_engine* engine, uint32_t slot, const uint8_t* bytes, uint32_t length) {
  if (!engine || !engine->compiled || running(engine) || slot >= 64 || !bytes || length < 44 || length > 32 * 1024 * 1024)
    return fail(engine, PF_INVALID_PROGRAM, "Invalid external WAV preparation");
  auto u16 = [](const uint8_t* p) { return uint32_t(p[0]) | uint32_t(p[1]) << 8; };
  auto u32 = [](const uint8_t* p) { return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24; };
  if (std::memcmp(bytes, "RIFF", 4) || std::memcmp(bytes + 8, "WAVE", 4) || uint64_t(u32(bytes + 4)) + 8 != length)
    return fail(engine, PF_INVALID_PROGRAM, "Invalid WAV container");
  const uint8_t* format = nullptr; const uint8_t* pcm = nullptr; uint32_t pcm_bytes = 0;
  uint64_t cursor = 12;
  while (cursor < length) {
    if (length - cursor < 8) return fail(engine, PF_INVALID_PROGRAM, "Truncated WAV chunk");
    const uint8_t* chunk = bytes + cursor; uint32_t size = u32(chunk + 4);
    if (uint64_t(size) > length - cursor - 8) return fail(engine, PF_INVALID_PROGRAM, "Truncated WAV payload");
    if (!std::memcmp(chunk, "fmt ", 4)) {
      if (format || size < 16) return fail(engine, PF_INVALID_PROGRAM, "Invalid WAV format chunk");
      format = chunk + 8;
    } else if (!std::memcmp(chunk, "data", 4)) {
      if (pcm) return fail(engine, PF_INVALID_PROGRAM, "Multiple WAV data chunks");
      pcm = chunk + 8; pcm_bytes = size;
    }
    cursor += 8 + uint64_t(size) + (size & 1);
  }
  if (cursor != length || !format || !pcm) return fail(engine, PF_INVALID_PROGRAM, "Missing WAV audio format or data");
  uint32_t code = u16(format), channels = u16(format + 2), source_rate = u32(format + 4);
  uint32_t align = u16(format + 12), bits = u16(format + 14);
  if ((code != 1 || bits != 16) && (code != 3 || bits != 32)) return fail(engine, PF_INVALID_PROGRAM, "Use PCM16 or float32 WAV audio");
  if ((channels != 1 && channels != 2) || source_rate < 8000 || source_rate > 192000 || align != channels * (bits / 8)
    || u32(format + 8) != source_rate * align || !pcm_bytes || pcm_bytes % align || pcm_bytes / align > source_rate * 30)
    return fail(engine, PF_INVALID_PROGRAM, "Invalid WAV audio dimensions");
  uint32_t source_frames = pcm_bytes / align;
  double output_count = std::ceil(source_frames * engine->rate / source_rate);
  if (output_count < 1 || output_count > UINT32_MAX) return fail(engine, PF_INVALID_PROGRAM, "WAV sample is too long");
  uint32_t count = uint32_t(output_count);
  auto left = std::unique_ptr<float[]>(new (std::nothrow) float[count]);
  auto right = channels == 2 ? std::unique_ptr<float[]>(new (std::nothrow) float[count]) : nullptr;
  if (!left || (channels == 2 && !right)) return fail(engine, PF_ALLOCATION_FAILED);
  auto sample = [&](uint32_t frame, uint32_t channel) {
    const uint8_t* p = pcm + uint64_t(frame) * align + channel * (bits / 8);
    if (code == 1) { uint32_t value = u16(p); return float(value >= 32768 ? int(value) - 65536 : int(value)) / 32768.f; }
    uint32_t value = u32(p); float result; std::memcpy(&result, &value, sizeof(result)); return result;
  };
  for (uint32_t frame = 0; frame < source_frames; ++frame) for (uint32_t channel = 0; channel < channels; ++channel)
    if (!std::isfinite(sample(frame, channel))) return fail(engine, PF_INVALID_PROGRAM, "WAV contains nonfinite audio");
  for (uint32_t frame = 0; frame < count; ++frame) {
    double position = frame * double(source_rate) / engine->rate;
    uint32_t first = std::min(source_frames - 1, uint32_t(position)), second = std::min(source_frames - 1, first + 1);
    double fraction = position - first;
    left[frame] = float(sample(first, 0) * (1 - fraction) + sample(second, 0) * fraction);
    if (right) right[frame] = float(sample(first, 1) * (1 - fraction) + sample(second, 1) * fraction);
  }
  return engine->compiled->prepare_external_sample(slot, left.get(), right.get(), count)
    ? accepted(engine) : fail(engine, PF_INVALID_PROGRAM, "External sample slot is unavailable");
}
int pf_prepare_external_sample(pf_engine* engine, uint32_t slot, const float* left, const float* right, uint32_t frames) {
  if (!engine || !engine->compiled || running(engine)) return fail(engine, PF_INVALID_PROGRAM);
  return engine->compiled->prepare_external_sample(slot, left, right, frames) ? accepted(engine) : fail(engine, PF_INVALID_PROGRAM, "External sample preparation rejected");
}
int pf_trigger_external(pf_engine* engine, uint32_t slot) {
  if (!engine || !engine->compiled) return fail(engine, PF_INVALID_PROGRAM);
  int result = engine->compiled->trigger_external(slot);
  return result == PF_OK ? accepted(engine) : fail(engine, result);
}
int pf_copy_take_audio(const pf_engine* engine, uint32_t take, uint32_t offset, uint32_t frames, float* stereo) {
  if (!engine || !engine->compiled || running(engine)) return -1;
  return engine->compiled->copy_take_audio(take, offset, frames, stereo);
}
void pf_compiled_take_info(const pf_engine* engine, uint32_t take, double* out) {
  if (!out) return;
  if (engine && engine->compiled) engine->compiled->take_info(take, out);
  else { std::fill(out, out + PF_TAKE_FIELDS, 0); out[PF_TAKE_SOURCE_END] = out[PF_TAKE_SELECTION] = -1; }
}
static int start_preflight_step(pf_engine* engine) {
  if (engine->preflight.stage == PF_PREFLIGHT_AWAITING_START) {
    const RunRequest run = engine->preflight.run;
    return start_run(engine, run, -1, false);
  }
  if (!engine->microphone && !engine->compiled->reference_only()) return fail(engine, PF_MICROPHONE_REQUIRED);
  if (engine->preflight.stage == waiting_reference) {
    engine->tuning->close();
    if (!engine->tuning->configure(engine->compiled->preflight_reference_midi(), tuner::Scale::Chromatic)
      || !engine->tuning->cue()) return fail(engine, PF_ACTION_FAILED, "Could not play the vocal reference");
    engine->preflight.stage = playing_reference;
    emit(engine, PF_STATE, engine->processed);
    return accepted(engine);
  }
  const int step = (engine->preflight.stage - waiting_first_take) / 2;
  const int bars = engine->compiled->preflight_bars(step);
  if (!bars) return fail(engine, PF_INVALID_START, "Missing pre-flight take");
  ++engine->preflight.stage;
  if (start_run(engine, {engine->preflight.run.bpm, 1, 1, bars, 0, 0}, step, false) < 0) {
    --engine->preflight.stage;
    return -1;
  }
  return PF_OK;
}
static int release_gesture_preflight(pf_engine* engine) {
  engine->preflight.held = 0;
  if (!engine->microphone) return fail(engine, PF_MICROPHONE_REQUIRED);
  const int step = (engine->preflight.stage - waiting_first_take) / 2;
  const int bars = engine->compiled->preflight_bars(step);
  ++engine->preflight.stage;
  if (start_run(engine, {engine->preflight.run.bpm, 0, 1, bars, 0, 0}, step, false) < 0) {
    --engine->preflight.stage;
    return -1;
  }
  const int code = engine->live_authorized ? engine->compiled->begin_gesture_preflight(engine->processed) : PF_CAPTURE_EFFECTS_UNAVAILABLE;
  if (code != PF_OK) {
    silence(engine, 3, true);
    --engine->preflight.stage;
    engine->phase = PF_IDLE;
    return fail(engine, code);
  }
  return accepted(engine);
}
int pf_start(pf_engine* engine, double bpm, int count, int start, int end, int loop, int automatic) {
  if (!engine) return -1;
  if (engine->preflight.stage == PF_PREFLIGHT_AWAITING_START) return fail(engine, PF_INVALID_START, "Press Mushroom to start the count-in");
  if (running(engine) || engine->preflight.stage) return fail(engine, PF_INVALID_START, "Stop before starting another run");
  if (engine->required_tuning) return fail(engine, PF_INVALID_START, "Lock every note before starting");
  if (tuner_waits_for_mushroom(engine)) return fail(engine, PF_INVALID_START, "Press Mushroom to start the count-in");
  if (!std::isfinite(bpm) || bpm < 40 || bpm > 240 || count < 0 || count > 4 || start < 1 || end < start || end > engine->song->bars || !flag(loop) || !flag(automatic)) return fail(engine, PF_INVALID_START);
  const RunRequest run{bpm, count, start, end, loop, automatic};
  if (engine->compiled && !engine->tuning_complete) {
    const auto& setup = engine->compiled->tuning_setup();
    if (setup.count) {
      if (!engine->microphone) return fail(engine, PF_MICROPHONE_REQUIRED);
      silence(engine);
      engine->phase = PF_IDLE; engine->event_head = engine->event_count = 0; engine->sequence = 0;
      engine->tuning_run = run;
      const int result = pf_begin_tuning_bank(engine, setup.profile, setup.slots, setup.count, setup.root, setup.scale);
      if (result < 0) engine->tuning_run.reset();
      return result;
    }
  }
  const int step = engine->compiled ? engine->compiled->first_missing_preflight_step() : -1;
  const bool needs_reference = engine->compiled && engine->compiled->reference_only() && start == 1;
  if (step < 0 && !needs_reference) return start_run(engine, run, -1, true);
  if (step >= 0 && !engine->microphone) return fail(engine, PF_MICROPHONE_REQUIRED);
  silence(engine);
  engine->phase = PF_IDLE; engine->event_head = engine->event_count = 0; engine->sequence = 0;
  engine->preflight = {run, engine->compiled->preflight_reference_midi() >= 0 ? waiting_reference : waiting_first_take + 2 * step};
  emit(engine, PF_STATE, engine->processed);
  return accepted(engine);
}
int pf_preflight_stage(const pf_engine* engine) {
  return !engine ? 0 : engine->tuning_run ? PF_PREFLIGHT_TUNING : engine->preflight.stage;
}
void pf_stop(pf_engine* engine) {
  if (!engine) return;
  engine->phase = PF_IDLE; engine->count_remaining = 0;
  engine->error_code = PF_OK; engine->error = ""; silence(engine); emit(engine, PF_STATE);
}
int pf_set_tuner_output(pf_engine* engine, int enabled) {
  if (!engine || !flag(enabled) || running(engine)) return fail(engine, PF_INVALID_PROGRAM, "Tuner output must be set while stopped");
  engine->tuner_output = enabled;
  return 0;
}
int pf_tuner_command_apply(pf_engine* engine, int command, uint32_t expected, int value, int scale) {
  if (!engine || !engine->tuning) return -1;
  if (engine->tuning->snapshot().commandRevision != expected) return fail(engine, PF_COMMAND_CONFLICT, "Tuner changed. Refresh its state and retry.");
  if (engine->preflight.stage) return fail(engine, PF_ACTION_FAILED, "The vocal setup owns the reference tone");
  if (command != PF_TUNER_CLOSE && command != PF_TUNER_SILENCE && running(engine)) return fail(engine, PF_ACTION_FAILED, "Stop the performance before using the tuner.");
  if (tuner_waits_for_mushroom(engine) && command != PF_TUNER_CLOSE)
    return fail(engine, PF_ACTION_FAILED, "Press Mushroom to start the count-in");
  if (engine->required_tuning && command != PF_TUNER_CLOSE)
    return fail(engine, PF_ACTION_FAILED, "Sing the note and turn clockwise then counterclockwise to lock it");
  bool applied = false;
  switch (command) {
    case PF_TUNER_CONFIGURE: applied = engine->tuning->configure(value, static_cast<tuner::Scale>(scale)); break;
    case PF_TUNER_CUE: applied = engine->tuning->cue(); break;
    case PF_TUNER_PLAY_SCALE: applied = engine->tuning->playScale(); break;
    case PF_TUNER_SILENCE: applied = engine->tuning->silence(); break;
    case PF_TUNER_CONFIRM: return advance_tuning_note(engine);
    case PF_TUNER_LISTEN:
      if (!flag(value) || (value && !engine->microphone)) return fail(engine, PF_MICROPHONE_REQUIRED);
      applied = engine->tuning->setListening(value != 0); break;
    case PF_TUNER_CLOSE: cancel_required_tuning(engine); applied = engine->tuning->close(); break;
    default: return fail(engine, PF_INVALID_PROGRAM, "Unknown tuner command");
  }
  if (!applied) return fail(engine, PF_INVALID_PROGRAM, "Invalid tuner command or scale selection");
  if (engine->compiled && command == PF_TUNER_CONFIGURE) engine->compiled->cancel_tuning_bank();
  else if (engine->compiled && command != PF_TUNER_CONFIRM) engine->compiled->pause_tuning_bank();
  engine->error_code = PF_OK; engine->error = "";
  return 0;
}
int pf_audition_tambourine(pf_engine* engine, int32_t velocity, int32_t slot) {
  if (!engine || velocity < -1 || velocity > 127 || slot < -1 || slot >= 64 || (slot >= 0 && velocity <= 0)) return -1;
  if (velocity == -1) {
    reset_tambourine(engine);
    return 0;
  }
  if (!engine->compiled) return -1;
  if (velocity > 0) {
    if (!engine->tambourine_armed) return -1;
    if (slot >= 0) return engine->compiled->audition_external(uint32_t(slot)) == PF_OK ? 0 : -1;
    return engine->percussion && engine->percussion->note_on(patches::tambourine_note, velocity) ? 0 : -1;
  }
  if (!engine->percussion) {
    if (running(engine)) return -1;
    engine->percussion = patches::ShakePercussion::create(engine->rate);
    if (!engine->percussion) return -1;
  }
  engine->tambourine_armed = true;
  return 0;
}
int pf_tambourine_active(const pf_engine* engine) {
  return engine && engine->tambourine_armed &&
    ((engine->compiled && engine->compiled->external_audition_active()) || (engine->percussion && engine->percussion->active()));
}
int pf_audio_needed(const pf_engine* engine) {
  if (pf_preflight_stage(engine)) return 1;
  if (!engine || !engine->tuning) return 0;
  const auto state = engine->tuning->snapshot();
  return running(engine) || pf_tambourine_active(engine) || state.listening || state.previewKind != tuner::PreviewKind::Silent;
}
void pf_tuner_info(const pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + PF_TUNER_FIELDS, 0);
  if (!engine || !engine->tuning) return;
  const auto state = engine->tuning->snapshot();
  const auto& pitch = state.detector;
  out[PF_TUNER_REVISION] = state.commandRevision; out[PF_TUNER_ROOT] = state.rootMidi;
  out[PF_TUNER_SCALE] = int(state.scale); out[PF_TUNER_STEP] = state.step; out[PF_TUNER_COUNT] = state.targetCount;
  out[PF_TUNER_COMPLETE] = state.complete; out[PF_TUNER_LISTENING] = state.listening;
  out[PF_TUNER_PREVIEW_KIND] = int(state.previewKind); out[PF_TUNER_PREVIEW_STEP] = state.previewStep;
  out[PF_TUNER_PITCH_STATUS] = int(pitch.status); out[PF_TUNER_FREQUENCY] = pitch.frequency;
  out[PF_TUNER_MIDI] = pitch.midi; out[PF_TUNER_CENTS] = pitch.cents; out[PF_TUNER_CONFIDENCE] = pitch.confidence;
  out[PF_TUNER_RMS] = pitch.rms; out[PF_TUNER_ROUNDED_MIDI] = pitch.roundedMidi;
  out[PF_TUNER_LETTER] = pitch.note.letter; out[PF_TUNER_ACCIDENTAL] = pitch.note.accidental;
  out[PF_TUNER_OCTAVE] = pitch.note.octave; out[PF_TUNER_FRAME] = double(state.frameCount);
  for (unsigned i = 0; i < state.targetCount; ++i) {
    const auto& note = state.targets[i]; double* row = out + PF_TUNER_TARGETS + i * PF_TUNER_TARGET_FIELDS;
    row[PF_TUNER_TARGET_MIDI] = note.midi; row[PF_TUNER_TARGET_LETTER] = note.letter;
    row[PF_TUNER_TARGET_ACCIDENTAL] = note.accidental; row[PF_TUNER_TARGET_OCTAVE] = note.octave;
  }
}
int pf_select(pf_engine* engine, int id) {
  if (!engine || !channel(id)) return fail(engine, PF_INVALID_CHANNEL);
  engine->selected = id; engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_set_channel(pf_engine* engine, int id, double gain, int muted) {
  if (!engine || !channel(id)) return fail(engine, PF_INVALID_CHANNEL);
  if (sample_result(engine, st_set_channel(engine->sampler, id, gain, muted)) < 0) return -1;
  if (engine->compiled) engine->compiled->set_channel(id, gain, muted != 0);
  engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_set_automatic(pf_engine* engine, int automatic) {
  if (!engine || !flag(automatic)) return fail(engine, PF_INVALID_PROGRAM, "Automatic must be boolean");
  engine->automatic = automatic; engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_set_click(pf_engine* engine, int enabled) {
  if (!engine || !flag(enabled)) return fail(engine, PF_INVALID_PROGRAM, "Click must be boolean");
  if (engine->mode == PF_PRACTICE) engine->song_click = enabled; else engine->generic_click = enabled;
  if (!click_enabled(engine)) engine->click_start = -infinity;
  engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_set_click_gain(pf_engine* engine, double gain) {
  if (!engine || !std::isfinite(gain) || gain < 0 || gain > 1) return fail(engine, PF_INVALID_PROGRAM, "Invalid click gain");
  engine->click_gain = gain; return 0;
}
int pf_set_microphone(pf_engine* engine, int enabled) {
  if (!engine || !flag(enabled)) return fail(engine, PF_INVALID_PROGRAM, "Microphone state must be boolean");
  engine->microphone = enabled;
  if (!enabled) {
    if (engine->preflight.stage) { engine->phase = PF_IDLE; engine->count_remaining = 0; silence(engine); }
    cancel_required_tuning(engine);
    engine->tuning->close();
    if (engine->compiled) engine->compiled->microphone_lost();
    clear_live(engine);
    for (int id = 0; id < ST_CHANNELS; ++id) sq_cancel_recording(engine->sequencer, id);
    for (int id = 0; id < PF_CHANNELS; ++id) { engine->pending[id].present = false; engine->resume[id] = -1; }
    st_stop_all_recordings(engine->sampler, 5);
  }
  engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_prepare_voice_effects(pf_engine* engine, const pf_effect_definition* effects, const uint32_t* counts, const uint32_t* revisions) {
  if (!engine) return -1;
  if (engine->mode != PF_PRACTICE || running(engine) || engine->live_authorized || !counts || !revisions) return fail(engine, PF_INVALID_EFFECTS);
  for (int id = 0; id < ST_CHANNELS; ++id) {
    double queued[SQ_RECORD_FIELDS]; sq_record_info(engine->sequencer, id, queued);
    if (recording(engine, id) || queued[SQ_RECORD_PRESENT]) return fail(engine, PF_INVALID_EFFECTS, "Stop capture before preparing voice effects");
  }
  for (const Pending& pending : engine->pending) if (pending.present && (pending.cue.kind == PF_ARM || pending.cue.kind == PF_COMMIT_ARM)) return fail(engine, PF_INVALID_EFFECTS);
  uint32_t offsets[PF_VOICE_PROFILES]{}, total = 0; bool changed[PF_VOICE_PROFILES]{};
  for (int voice = 0; voice < PF_VOICE_PROFILES; ++voice) {
    const auto& old = engine->profiles[voice];
    if (counts[voice] > PF_MAX_LIVE_EFFECTS || !revisions[voice] || revisions[voice] < old.revision || (counts[voice] && !effects)) return fail(engine, PF_INVALID_EFFECTS);
    offsets[voice] = total;
    bool same = counts[voice] == old.count;
    for (uint32_t stage = 0; stage < counts[voice]; ++stage) {
      const auto& effect = effects[total + stage];
      if (!valid_effect(effect)) return fail(engine, PF_INVALID_EFFECTS);
      if (same && !same_effect(effect, old.definitions[stage])) same = false;
    }
    if (revisions[voice] == old.revision && !same) return fail(engine, PF_INVALID_EFFECTS);
    changed[voice] = !old.rack || revisions[voice] != old.revision;
    total += counts[voice];
  }
  std::unique_ptr<patches::Rack> racks[PF_VOICE_PROFILES];
  const patches::Rack* definitions[PF_VOICE_PROFILES];
  for (int voice = 0; voice < PF_VOICE_PROFILES; ++voice) {
    if (changed[voice]) {
      racks[voice] = prepare_rack(engine->rate, counts[voice] ? effects + offsets[voice] : nullptr, counts[voice]);
      if (!racks[voice]) return fail(engine, PF_ALLOCATION_FAILED);
    }
    definitions[voice] = changed[voice] ? racks[voice].get() : engine->profiles[voice].rack.get();
  }
  if (engine->compiled && !engine->compiled->prepare_effects(definitions, revisions)) return fail(engine, PF_ALLOCATION_FAILED, "Could not prepare voice capture resources");
  for (int voice = 0; voice < PF_VOICE_PROFILES; ++voice) {
    auto& profile = engine->profiles[voice];
    if (racks[voice]) profile.rack = std::move(racks[voice]);
    profile.count = counts[voice]; profile.revision = revisions[voice];
    for (uint32_t stage = 0; stage < profile.count; ++stage) profile.definitions[stage] = effects[offsets[voice] + stage];
  }
  engine->error_code = PF_OK; engine->error = ""; emit(engine, PF_STATE); return 0;
}
int pf_prepare_live_effects(pf_engine* engine, const pf_effect_definition* effects, uint32_t count, uint32_t revision) {
  if (!engine || count > PF_MAX_LIVE_EFFECTS || (count && !effects)) return fail(engine, PF_INVALID_EFFECTS);
  pf_effect_definition all[PF_VOICE_PROFILES * PF_MAX_LIVE_EFFECTS]; uint32_t counts[PF_VOICE_PROFILES], revisions[PF_VOICE_PROFILES];
  for (int voice = 0; voice < PF_VOICE_PROFILES; ++voice) {
    counts[voice] = count; revisions[voice] = revision;
    for (uint32_t stage = 0; stage < count; ++stage) all[voice * count + stage] = effects[stage];
  }
  return pf_prepare_voice_effects(engine, all, counts, revisions);
}
void pf_voice_info(const pf_engine* engine, uint32_t profile, double* out) {
  if (!out) return;
  std::fill(out, out + PF_VOICE_FIELDS, 0);
  if (!engine || profile >= PF_VOICE_PROFILES) return;
  const auto& voice = engine->profiles[profile];
  out[PF_VOICE_PREPARED] = bool(voice.rack); out[PF_VOICE_REVISION] = voice.revision; out[PF_VOICE_STAGE_COUNT] = voice.count;
  if (live_active(engine)) out[PF_VOICE_ACTIVITY] = engine->compiled ? engine->compiled->profile_activity(profile) : profile == PF_DEFAULT_PROFILE ? PF_VOICE_LIVE : PF_VOICE_STANDBY;
  if (engine->compiled && profile == PF_BACKUP_PROFILE) {
    out[PF_VOICE_ROTATION_ELIGIBLE] = engine->compiled->rotation_eligible(); out[PF_VOICE_ROTATION_REMAINING] = engine->compiled->rotation_remaining();
  }
}
void pf_voice_effect_info(const pf_engine* engine, uint32_t profile, uint32_t stage, double* out) {
  if (!out) return;
  std::fill(out, out + PF_VOICE_EFFECT_FIELDS, 0);
  if (!engine || profile >= PF_VOICE_PROFILES || stage >= engine->profiles[profile].count) return;
  const auto& effect = engine->profiles[profile].definitions[stage];
  out[PF_VOICE_EFFECT_TYPE] = effect.type; out[PF_VOICE_EFFECT_VERSION] = effect.version;
  if (effect.type == PF_EFFECT_SLAPBACK) {
    const auto& p = effect.parameters.slapback;
    out[PF_VOICE_EFFECT_PARAMETER_0] = p.delay_ms; out[PF_VOICE_EFFECT_PARAMETER_1] = p.feedback; out[PF_VOICE_EFFECT_PARAMETER_2] = p.wet;
  } else if (effect.type == PF_EFFECT_HALL_REVERB) {
    out[PF_VOICE_EFFECT_PARAMETER_0] = effect.parameters.hall_reverb_wet;
  } else {
    const auto& p = effect.parameters.chorus;
    out[PF_VOICE_EFFECT_PARAMETER_0] = p.rate_hz; out[PF_VOICE_EFFECT_PARAMETER_1] = p.depth_ms; out[PF_VOICE_EFFECT_PARAMETER_2] = p.base_delay_ms; out[PF_VOICE_EFFECT_PARAMETER_3] = p.wet;
  }
}
void pf_tempo_info(const pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + PF_TEMPO_FIELDS, 0);
  if (engine) std::copy(engine->tempo_info, engine->tempo_info + PF_TEMPO_FIELDS, out);
}
void pf_live_info(const pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + PF_LIVE_FIELDS, 0);
  if (!engine) return;
  out[PF_LIVE_PREPARED] = bool(engine->profiles[PF_DEFAULT_PROFILE].rack); out[PF_LIVE_ACTIVE] = live_active(engine);
  out[PF_LIVE_REVISION] = engine->profiles[PF_DEFAULT_PROFILE].revision; out[PF_LIVE_STAGE_COUNT] = engine->profiles[PF_DEFAULT_PROFILE].count;
  out[PF_LIVE_CAPTURE_SUPPORTED] = bool(engine->compiled) || engine->profiles[PF_DEFAULT_PROFILE].count == 0;
}
int pf_control(pf_engine* engine, int control, double value, const uint16_t* command_id, uint32_t command_length) {
  if (!engine) return -1;
  engine->error_code = PF_OK; engine->error = "";
  if ((!command_id && command_length) || (command_id && (!command_length || command_length > 200))) {
    fail(engine, PF_INVALID_COMMAND_ID); emit(engine, PF_CONTROL, (control == 5 || control == 7 || control >= 8) ? engine->processed : -1, 0, control, value); return -1;
  }
  if (command_id) {
    bool nonspace = false;
    for (uint32_t index = 0; index < command_length; ++index) if (!whitespace(command_id[index])) nonspace = true;
    if (!nonspace) { fail(engine, PF_INVALID_COMMAND_ID); emit(engine, PF_CONTROL, (control == 5 || control == 7 || control >= 8) ? engine->processed : -1, 0, control, value); return -1; }
    for (const Dedup& item : engine->dedup) if (item.present && item.length == command_length && std::memcmp(item.id, command_id, command_length * sizeof(uint16_t)) == 0) {
      if (item.control != control || ((control == 5 || control == 7) && item.value != value)) { fail(engine, PF_COMMAND_CONFLICT); emit(engine, PF_CONTROL, (control == 5 || control == 7 || control >= 8) ? engine->processed : -1, 0, control, value); return -1; }
      emit(engine, PF_CONTROL, (control == 5 || control == 7 || control >= 8) ? engine->processed : -1, 1, control, value); return 0;
    }
  }
  int result = 0;
  if (channel(control)) result = press(engine, control);
  else if (control == 4) { engine->phase = PF_IDLE; engine->count_remaining = 0; silence(engine); }
  else if (control == 5) {
    if (!std::isfinite(value)) result = fail(engine, PF_INVALID_KNOB);
    else if (engine->compiled && !running(engine) && engine->tuning->snapshot().listening) {
      if (engine->compiled->tuning_motion(value, engine->processed, engine->required_tuning))
        result = advance_tuning_note(engine);
    } else if (engine->compiled && live_active(engine)) {
      int code = engine->compiled->rotate(value, engine->processed, engine->bpm);
      if (code != PF_OK) result = fail(engine, code);
    }
  } else if (control == 7) {
    if (value != 0 && value != 1) result = fail(engine, PF_INVALID_PROGRAM, "Cue button must be released or held");
    else {
      bool rising = value == 1 && !engine->cue_button_held;
      engine->cue_button_held = value == 1;
      if (value == 0 && engine->compiled) {
        const int code = engine->compiled->release_input(5, 5, engine->processed, engine->bpm, live_active(engine));
        if (code != PF_OK) result = fail(engine, code);
      }
      if (rising && running(engine)) {
        if (engine->compiled) {
          int code = engine->compiled->press_current(engine->processed, engine->bpm, engine->microphone);
          if (code != PF_OK) result = fail(engine, code);
        } else {
          int first_error = PF_OK;
          for (int pass = 0; pass < 2; ++pass) for (int button = 0; button < PF_CHANNELS; ++button) {
            int kind = current_cue(engine, button).kind;
            if (kind == PF_NONE || ((kind == PF_COMMIT || kind == PF_COMMIT_ARM) != (pass == 0))) continue;
            int accepted = press(engine, button);
            emit(engine, PF_CONTROL, engine->processed, accepted >= 0, button, 0);
            if (accepted < 0 && first_error == PF_OK) first_error = engine->error_code;
          }
          if (first_error != PF_OK) result = fail(engine, first_error);
        }
      }
    }
  } else if (control >= 16 && control < 80) {
    int code = engine->compiled ? engine->compiled->trigger_external(uint32_t(control - 16)) : PF_INVALID_PROGRAM;
    if (code != PF_OK && code != PF_CUE_LATE) result = fail(engine, code);
  } else if (control >= 8 && control < 8 + PF_CHANNELS) {
    if (engine->compiled) {
      const auto owner = uint64_t(control - 8 + 1);
      const int code = engine->compiled->release_input(owner, owner, engine->processed, engine->bpm, live_active(engine));
      if (code != PF_OK) result = fail(engine, code);
    }
  } else if (control == 6) { int code = tempo_hit(engine, 0, 0); if (code != PF_OK) result = fail(engine, code); }
  else result = fail(engine, PF_INVALID_CHANNEL);
  if (result >= 0 && command_id) {
    Dedup& item = engine->dedup[engine->dedup_cursor++ % dedup_capacity];
    item.present = true; std::memcpy(item.id, command_id, command_length * sizeof(uint16_t)); item.length = command_length; item.control = control; item.value = value;
  }
  emit(engine, PF_CONTROL, (control == 5 || control == 7 || control >= 8) ? engine->processed : -1, result >= 0, control, value);
  return result;
}
static uint64_t input_source(uint32_t slot, double session, uint32_t input) noexcept {
  return (uint64_t(1) << 63) | (uint64_t(session) << 8) | (uint64_t(slot) << 3) | input;
}
int pf_input_attach(pf_engine* engine, uint32_t slot, double session, double generation,
  uint32_t kind, uint32_t released, uint32_t held) {
  if (!engine) return -1;
  uint64_t previous[8]{};
  double previous_session = 0;
  if (auto* producer = engine->inputs.producer(slot); producer && producer->active) {
    previous_session = producer->session;
    std::copy(std::begin(producer->ownership), std::end(producer->ownership), previous);
  }
  const int code = engine->inputs.attach(slot, session, generation, kind, released, held);
  if (code != PF_OK) return fail(engine, code);
  engine->bar_jump.cancel(previous[performance_input::pedal]);
  if (engine->compiled && previous_session) for (uint32_t input = 0; input < 8; ++input) {
    engine->compiled->cancel_input(input_source(slot, previous_session, input));
    if (engine->preflight.held == previous[input]) engine->preflight.held = 0;
    engine->compiled->release_owner(previous[input]);
  }
  emit(engine, PF_STATE, engine->processed); return accepted(engine);
}
int pf_input_is_panic(const pf_engine* engine, uint32_t slot, double session, double generation,
  double sequence, uint32_t input, double value) {
  if (!engine || value != 1 || engine->inputs.check(slot, session, generation, sequence, input, value) != PF_OK) return 0;
  const auto* producer = engine->inputs.producer(slot);
  if (!(producer->released & (1u << input)) || (producer->held & (1u << input))) return 0;
  if (producer->kind == PF_INPUT_PHYSICAL) {
    if (input == performance_input::mushroom) return gesture_preflight_button(engine) < 0 && !tuner_waits_for_mushroom(engine) && !preflight_waits_for_mushroom(engine) && !mushroom_recovers_capture(engine);
    return input < PF_INPUT_SWITCHES && engine->inputs.binding(input).kind == PF_INPUT_PANIC;
  }
  return input == 4 && gesture_preflight_button(engine) < 0 && !tuner_waits_for_mushroom(engine) && !preflight_waits_for_mushroom(engine);
}
int pf_input_event(pf_engine* engine, uint32_t slot, double session, double generation,
  double sequence, uint32_t input, double value) {
  if (!engine) return -1;
  const int checked = engine->inputs.check(slot, session, generation, sequence, input, value);
  if (checked != PF_OK) return fail(engine, checked);
  auto* producer = engine->inputs.producer(slot);
  const int edge = engine->inputs.observe(slot, session, sequence, input, value);
  if (edge < 0) return fail(engine, edge == PP_STALE ? PF_STALE_INPUT : PF_INVALID_INPUT);
  if (edge != PP_IGNORED) {
    double* event = emit(engine, PF_IDENTIFIED_INPUT, engine->processed, -1, input, value);
    event[PF_EVENT_ERROR] = PF_OK;
    event[PF_EVENT_INPUT_SLOT] = slot;
    event[PF_EVENT_INPUT_SESSION] = session;
    event[PF_EVENT_INPUT_GENERATION] = generation;
    event[PF_EVENT_INPUT_SEQUENCE] = sequence;
    event[PF_EVENT_INPUT_KIND] = producer->kind;
    event[PF_EVENT_INPUT_EDGE] = edge;
  }
  if (edge == PP_RELEASE || edge == PP_MOVEMENT || edge == PP_PRESS) {
    if (can_dial_bar(engine) && engine->bar_jump.arm(engine->processed, engine->rate)) emit(engine, PF_STATE, engine->processed);
  }
  if (edge == PP_RELEASE) {
    const uint64_t owner = producer->ownership[input];
    producer->ownership[input] = 0;
    if (producer->kind == PF_INPUT_PHYSICAL && input == performance_input::pedal) {
      if (const auto release = engine->bar_jump.release(owner, nearest_transport_count(engine), engine->start, engine->end, engine->beats_per_bar)) finish_bar_jump(engine, *release);
      emit(engine, PF_STATE, engine->processed);
      return 0;
    }
    if (owner && owner == engine->preflight.held && gesture_preflight_button(engine) >= 0) {
      const int result = release_gesture_preflight(engine);
      emit(engine, PF_STATE, engine->processed);
      return result;
    }
    if (engine->compiled) {
      const int code = engine->compiled->release_input(owner, input_source(slot, session, input), engine->processed, engine->bpm, live_active(engine));
      if (code != PF_OK) return fail(engine, code);
    }
  } else if (edge == PP_MOVEMENT) {
    if (producer->kind == PF_INPUT_PHYSICAL) {
      const auto previous = engine->bar_jump.bar_target();
      if (engine->bar_jump.move(producer->ownership[performance_input::pedal], value, engine->start, engine->end)) {
        if (previous != engine->bar_jump.bar_target()) emit(engine, PF_STATE, engine->processed);
        return accepted(engine);
      }
    }
    if (producer->kind == PF_INPUT_PHYSICAL && input == performance_input::knob_observation) return accepted(engine);
    return pf_control(engine, 5, value, nullptr, 0);
  }
  else if (edge == PP_PRESS) {
    auto target = producer->kind == PF_INPUT_PHYSICAL ? engine->inputs.binding(input)
      : performance_input::Binding{input < 4 || input == 7 ? PF_INPUT_CUES : input == 4 ? PF_INPUT_PANIC : PF_INPUT_TEMPO,
        input < 4 ? 1u << input : input == 7 ? 15u : 0u};
    producer->ownership[input] = engine->inputs.ownership();
    const int gesture_button = gesture_preflight_button(engine);
    if (gesture_button >= 0 && target.kind == PF_INPUT_CUES) {
      if (target.rows == (1u << gesture_button)) {
        if (engine->preflight.stage % 2) {
          if (!engine->preflight.held) {
            engine->preflight.held = producer->ownership[input];
            engine->preflight.hold_frame = engine->processed;
          }
        } else {
          const int code = engine->compiled->commit_gesture_preflight(engine->processed);
          if (code != PF_OK) return fail(engine, code);
          advance_vocal_preflight(engine, engine->processed);
        }
      }
      return accepted(engine);
    }
    const bool mushroom = input == (producer->kind == PF_INPUT_PHYSICAL ? performance_input::mushroom : 4u);
    if (mushroom && tuner_waits_for_mushroom(engine)) {
      const RunRequest run = *engine->tuning_run;
      return start_run(engine, run, -1, false);
    }
    if (mushroom && preflight_waits_for_mushroom(engine)) return start_preflight_step(engine);
    if (mushroom && gesture_button >= 0) return accepted(engine);
    if (producer->kind == PF_INPUT_PHYSICAL && mushroom) {
      if (mushroom_recovers_capture(engine)) {
        engine->compiled->discard_capture();
        engine->restart_at_end = true;
        emit(engine, PF_STATE, engine->processed);
        return accepted(engine);
      }
      if (engine->compiled) engine->compiled->discard_capture();
      return pf_control(engine, 4, 1, nullptr, 0);
    }
    if (producer->kind == PF_INPUT_PHYSICAL && input == performance_input::pedal) {
      if (can_dial_bar(engine)) {
        engine->bar_jump.begin(producer->ownership[input], engine->processed, engine->bar);
      } else if (!running(engine)) emit(engine, PF_STATE, engine->processed);
      else if (const int code = tempo_hit(engine, 0, 0, true); code != PF_OK) return fail(engine, code);
      return accepted(engine);
    }
    if (producer->kind == PF_INPUT_PHYSICAL && can_dial_bar(engine) && target.kind == PF_INPUT_CUES) {
      const int direction = target.rows == 1u ? -1 : target.rows == 4u ? 1 : 0;
      if (direction && engine->bar_jump.shift(producer->ownership[performance_input::pedal], direction,
          nearest_transport_count(engine), engine->start, engine->end, engine->beats_per_bar)) {
        producer->ownership[input] = 0;
        emit(engine, PF_STATE, engine->processed);
        return accepted(engine);
      }
    }
    if (target.kind == PF_INPUT_PANIC) return pf_control(engine, 4, 0, nullptr, 0);
    if (target.kind == PF_INPUT_TEMPO) return pf_control(engine, 6, 0, nullptr, 0);
    if (target.kind == PF_INPUT_CUES && running(engine)) {
      if (engine->compiled) {
        const int code = engine->compiled->press_rows(target.rows, producer->ownership[input], engine->processed, engine->bpm, engine->microphone,
          input_source(slot, session, input));
        if (code != PF_OK) return fail(engine, code);
      } else {
        int first_error = PF_OK;
        for (int pass = 0; pass < 2; ++pass) for (int button = 0; button < PF_CHANNELS; ++button) {
          const int kind = current_cue(engine, button).kind;
          if (!(target.rows & (1u << button)) || kind == PF_NONE || ((kind == PF_COMMIT || kind == PF_COMMIT_ARM) != (pass == 0))) continue;
          const int result = press(engine, button);
          emit(engine, PF_CONTROL, engine->processed, result >= 0, button, 0);
          if (result < 0 && first_error == PF_OK) first_error = engine->error_code;
        }
        if (first_error != PF_OK) return fail(engine, first_error);
      }
    }
  }
  emit(engine, PF_STATE, engine->processed); return accepted(engine);
}
int pf_input_revoke(pf_engine* engine, uint32_t slot, double session) {
  if (!engine) return -1;
  auto* producer = engine->inputs.producer(slot);
  if (!producer || !performance_input::identity(session)) return fail(engine, PF_INVALID_INPUT);
  if (producer->session != session) return fail(engine, PF_STALE_INPUT);
  engine->bar_jump.cancel(producer->ownership[performance_input::pedal]);
  if (producer->active && engine->compiled) for (uint32_t input = 0; input < 8; ++input) {
    engine->compiled->cancel_input(input_source(slot, session, input));
    if (engine->preflight.held == producer->ownership[input]) engine->preflight.held = 0;
    engine->compiled->release_owner(producer->ownership[input]);
  }
  producer->active = false; std::fill(std::begin(producer->ownership), std::end(producer->ownership), 0);
  emit(engine, PF_STATE, engine->processed); return accepted(engine);
}
void pf_input_info(const pf_engine* engine, double* out) {
  if (!out) return;
  if (engine) engine->inputs.info(out); else std::fill(out, out + PF_INPUT_INFO_FIELDS, 0);
}
int pf_input_inherit(pf_engine* replacement, pf_engine* previous) {
  if (!replacement || !previous || replacement == previous || running(replacement) || running(previous))
    return fail(replacement, PF_INVALID_INPUT, "Cannot inherit input routing from a running or invalid engine");
  if (pf_set_jiggle_thresholds(replacement, previous->jiggle_travel, previous->jiggle_reversal) < 0)
    return -1;
  if (!replacement->inputs.inherit(previous->inputs)) return fail(replacement, PF_INVALID_INPUT, "Cannot inherit input routing epoch");
  replacement->light_sequence = previous->light_sequence;
  std::copy(std::begin(previous->light_image), std::end(previous->light_image), std::begin(replacement->light_image));
  return accepted(replacement);
}
int pf_on_beat(pf_engine* engine, double id, double when, double epoch) {
  if (!engine || !integer(id) || id < 0 || !frame(when) || !integer(epoch) || epoch < 0) return fail(engine, PF_ACTION_FAILED, "Invalid clock crossing");
  engine->clock_beat = id; engine->clock_frame = when; engine->trigger_count = 0;
  engine->error_code = PF_OK; engine->error = "";
  bool running = engine->mode == PF_PRACTICE && (engine->phase == PF_PLAYING || engine->phase == PF_COUNT_IN);
  bool stopped = false, downbeat = false;
  const auto destination = engine->jump_on_crossing;
  engine->jump_on_crossing.reset();
  if (running) {
    if (engine->last_beat >= 0 && epoch != engine->run_epoch) { fail(engine, PF_CLOCK_RESTARTED); stopped = true; }
    else if (engine->last_beat >= 0 && id <= engine->last_beat) return 0;
    else if (engine->last_beat >= 0 && id != engine->last_beat + 1) { fail(engine, PF_MISSED_BEAT); stopped = true; }
    if (stopped) { engine->phase = PF_IDLE; engine->count_remaining = 0; }
    else {
      engine->last_beat = id; engine->run_epoch = epoch;
      if (engine->phase == PF_COUNT_IN && engine->count_elapsed < engine->count_beats) {
        engine->bar = -1; engine->beat = engine->count_elapsed % engine->beats_per_bar + 1;
        engine->count_remaining = engine->count_beats - engine->count_elapsed++; downbeat = engine->beat == 1;
      } else {
        engine->phase = PF_PLAYING; engine->count_remaining = 0;
        if (destination) engine->position = destination->count;
        else ++engine->position;
        if (engine->position == (engine->end - engine->start + 1) * engine->beats_per_bar) {
          if (engine->loop || engine->restart_at_end) {
            engine->position = 0;
            engine->restart_at_end = false;
          } else { engine->phase = PF_ENDED; stopped = true; }
        }
        if (!stopped) {
          engine->bar = engine->start + engine->position / engine->beats_per_bar; engine->beat = engine->position % engine->beats_per_bar + 1; downbeat = engine->beat == 1;
          int absolute = ((engine->bar - 1) * engine->beats_per_bar + engine->beat - 1) % engine->song->length;
          if (engine->automatic) for (int index = 0; index < engine->song->event_count; ++index) if (engine->song->events[index].beat == absolute) engine->triggers[engine->trigger_count++] = engine->song->events[index];
        }
      }
    }
  }
  if (running && !stopped && downbeat) {
    for (int channel = 0; channel < PF_CHANNELS; ++channel) { engine->tap_position[channel] = 0; engine->used[channel] = false; }
    if (destination || engine->position == 0 || engine->count_elapsed == 1) sq_mark_one(engine->sequencer);
  }
  if (sequence_result(engine, sq_on_beat(engine->sequencer, id, when, epoch)) < 0) stopped = true;
  if (engine->compiled && running && (!stopped || engine->phase == PF_ENDED)) {
    const int bar = stopped ? engine->end + 1 : engine->bar;
    const int beat = stopped ? 1 : engine->beat;
    if (destination && !stopped) {
      if (destination->bar_jump) engine->compiled->relocate(bar, when, engine->bpm, live_active(engine), beat);
      else engine->compiled->shift_beat(bar, beat, when, engine->bpm, live_active(engine));
    }
    else engine->compiled->beat(engine->phase, bar, beat, engine->count_remaining, when, engine->bpm, live_active(engine));
    if (engine->compiled->error() != PF_OK) {
      int error = engine->compiled->error(); engine->compiled->clear_error();
      fail(engine, error); if (error != PF_LOOP_MISMATCH) stopped = true;
    }
  }
  if (running && !stopped) {
    for (int channel = 0; channel < PF_CHANNELS; ++channel) {
      if (engine->resume[channel] >= 0 && id >= engine->resume[channel]) {
        engine->resume[channel] = -1;
        if (sample_result(engine, st_trigger(engine->sampler, channel, std::ceil(when), 1, ST_LOOP, -1, -1)) < 0) stopped = true;
      }
    }
    for (int channel = 0; channel < PF_CHANNELS; ++channel) {
      Pending& pending = engine->pending[channel];
      if (!pending.present || id < pending.target) continue;
      pending.present = false;
      if (execute(engine, channel, pending.cue, when) < 0 && engine->error_code != PF_CAPTURE_EFFECTS_UNAVAILABLE) stopped = true;
    }
    if (downbeat) for (int index = 0; index < engine->song->playback_count; ++index) {
      const Playback& cue = engine->song->playback[index];
      if (cue.bar != engine->bar || engine->suppressed[cue.channel] || recording(engine, cue.channel) || !st_has(engine->sampler, cue.channel, cue.variant) || !st_is_looping(engine->sampler, cue.channel)) continue;
      if (sample_result(engine, st_trigger(engine->sampler, cue.channel, std::ceil(when), 1, ST_LOOP, -1, cue.variant)) < 0) stopped = true;
    }
    for (int index = 0; index < engine->trigger_count; ++index) {
      const ProgramEvent& trigger = engine->triggers[index];
      double arm[SQ_RECORD_FIELDS]; sq_record_info(engine->sequencer, trigger.channel, arm);
      if (st_has(engine->sampler, trigger.channel, -1) && !st_is_looping(engine->sampler, trigger.channel) && !engine->suppressed[trigger.channel] && !recording(engine, trigger.channel) && !(arm[SQ_RECORD_PRESENT] && arm[SQ_RECORD_ACTION] == SQ_START)) {
        if (sample_result(engine, st_trigger(engine->sampler, trigger.channel, when, trigger.gain, 0, -1, -1)) < 0) stopped = true;
      }
    }
  }
  const int preflight_step = active_preflight_step(engine);
  if (stopped && preflight_step >= 0 && engine->phase == PF_ENDED && !engine->error_code
    && engine->compiled->preflight_ready(preflight_step)) {
    advance_vocal_preflight(engine, when);
    return 1;
  }
  if (stopped) {
    if (engine->phase != PF_ENDED || preflight_step >= 0) engine->phase = PF_IDLE;
    if (preflight_step >= 0 && !engine->error_code) fail(engine, PF_NO_RECORDING, "Vocal setup take could not be stored");
    const bool full_song_end = engine->compiled && engine->end == engine->compiled->bars();
    silence(engine, 3, false, engine->phase == PF_ENDED && !engine->error_code && full_song_end);
  }
  if (click_enabled(engine)) {
    engine->click_start = when;
    engine->click_accent = engine->mode == PF_PRACTICE ? downbeat : std::fmod(id - engine->click_origin - 1, 4) == 0;
  } else engine->click_start = -infinity;
  if (running && !engine->finishing_printed_run) emit(engine, engine->error_code && engine->error_code != PF_CAPTURE_EFFECTS_UNAVAILABLE ? PF_FAULT : PF_BEAT, when);
  if (engine->compiled && running && !stopped) engine->compiled->publish_cue_entries(engine->end);
  return stopped && engine->error_code ? -1 : running ? 1 : 0;
}
static void dispatch_clock(pf_engine* engine, const double* event) {
  if (event[BT_E_TYPE] != BT_CLOCK || event[BT_E_EPOCH] != engine->epoch) return;
  const double when = event[BT_E_FRAME];
  if (event[BT_E_ID] == engine->pedal_tempo_beat) {
    const double bpm = event[BT_E_BPM];
    if (engine->compiled) engine->compiled->tempo_changed(when, engine->bpm, bpm);
    engine->bpm = bpm;
    engine->pedal_tempo_beat = -1;
  }
  pf_on_beat(engine, event[BT_E_ID], when, event[BT_E_EPOCH]);
}
void pf_flush(pf_engine* engine) {
  if (!engine) return;
  double state[BT_S_COUNT]; bt_snapshot(engine->tracker, state);
  if (engine->epoch != state[BT_S_EPOCH]) reset_epoch(engine, state[BT_S_EPOCH], state[BT_S_BEAT_ID]);
  double events[64 * BT_E_COUNT];
  unsigned count;
  do {
    count = bt_drain_events(engine->tracker, events, 64);
    for (unsigned index = 0; index < count; ++index) {
      const double* event = events + index * BT_E_COUNT;
      dispatch_clock(engine, event);
      queue_tracker(engine, event);
    }
  } while (count == 64);
  publish_beat_prediction_if_changed(engine);
}
static int process_stems(pf_engine* engine, const float* input, float* left, float* right, float* live_left, float* live_right, float* click, uint32_t frames, uint32_t& song_offset, uint32_t& song_frames) {
  if (!engine || !frame(engine->processed) || engine->processed < 0 || engine->processed + frames > safe_frame) return fail(engine, PF_ACTION_FAILED, "Invalid audio block");
  song_offset = song_frames = 0;
  pf_flush(engine);
  unsigned block = unsigned(std::max(1.0, std::min(1024.0, std::floor(engine->rate * 0.25))));
  for (unsigned offset = 0; offset < frames;) {
    unsigned length = std::min(block, frames - offset), cursor = 0;
    auto preview_before = tuner::PreviewKind::Silent;
    auto pitch_before = tuner::PitchStatus::Off;
    bool tuning_ready_before = false, tuning_changed = false;
    if (engine->required_tuning) {
      const auto tuning = engine->tuning->snapshot();
      preview_before = tuning.previewKind;
      pitch_before = tuning.detector.status;
      tuning_ready_before = engine->compiled->tuning_bank_ready(tuning.step);
    }
    engine->tuning->process(input ? input + offset : nullptr, engine->tuner_output && left ? left + offset : nullptr,
      engine->tuner_output && right ? right + offset : nullptr, length, engine->microphone);
    if (engine->preflight.stage == playing_reference && engine->tuning->snapshot().previewKind == tuner::PreviewKind::Silent) {
      engine->tuning->close();
      const int next_step = engine->compiled->first_missing_preflight_step();
      engine->preflight.stage = next_step < 0 ? PF_PREFLIGHT_AWAITING_START : waiting_first_take + 2 * next_step;
      emit(engine, PF_STATE, engine->processed);
    }
    if (engine->compiled && !running(engine)) {
      const auto tuning = engine->tuning->snapshot();
      engine->compiled->process_tuning_bank(input ? input + offset : nullptr, length,
        engine->microphone && tuning.listening && !tuning.complete && tuning.detector.status == tuner::PitchStatus::Pitched,
        tuning.detector.confidence, tuning.detector.midi, tuning.targets[tuning.step].midi, tuning.step, engine->required_tuning);
      tuning_changed = engine->required_tuning && (preview_before != tuning.previewKind
        || pitch_before != tuning.detector.status
        || tuning_ready_before != engine->compiled->tuning_bank_ready(tuning.step));
    }
    double start = engine->processed;
    auto render = [&](unsigned end) {
      const unsigned first = offset + cursor, count = end - cursor;
      const bool finishing = engine->finishing_printed_run;
      const uint32_t performed = engine->preflight.stage || engine->mode != PF_PRACTICE ? 0
        : engine->phase == PF_PLAYING ? count
        : finishing ? uint32_t(std::min<uint64_t>(count, engine->compiled->printed_tail_frames())) : 0;
      if (performed) {
        if (!song_frames) song_offset = first;
        song_frames += performed;
      }
      render_segment(engine, input ? input + first : nullptr, left ? left + first : nullptr,
        right ? right + first : nullptr, live_left ? live_left + first : nullptr,
        live_right ? live_right + first : nullptr, click ? click + first : nullptr, count, start + cursor);
      if (finishing && !engine->compiled->printed_tail_frames()) {
        engine->finishing_printed_run = false;
        emit(engine, PF_STATE, start + cursor + performed);
      }
    };
    const int previous_preview_count = engine->bar_jump.tracks_current_count() ? nearest_transport_count(engine) : -1;
    bt_process(engine->tracker, input ? input + offset : nullptr, length);
    double events[64 * BT_E_COUNT]; unsigned count;
    do {
      count = bt_drain_events(engine->tracker, events, 64);
      for (unsigned index = 0; index < count; ++index) {
        const double* event = events + index * BT_E_COUNT;
        if (event[BT_E_TYPE] == BT_CLOCK && event[BT_E_EPOCH] == engine->epoch) {
          const double crossing = event[BT_E_FRAME] - start;
          const double split = engine->compiled ? compiled::boundary_frame(crossing) : std::ceil(crossing);
          unsigned end = unsigned(std::max(double(cursor), std::min(double(length), split)));
          render(end);
          cursor = end;
          dispatch_clock(engine, event);
        }
        queue_tracker(engine, event);
      }
    } while (count == 64);
    render(length);
    const bool hold_armed = can_dial_bar(engine) && engine->bar_jump.arm(engine->processed, engine->rate);
    const bool preview_moved = previous_preview_count >= 0 && engine->bar_jump.tracks_current_count()
      && previous_preview_count != nearest_transport_count(engine);
    if (tuning_changed || hold_armed || preview_moved) emit(engine, PF_STATE, engine->processed);
    publish_beat_prediction_if_changed(engine);
    offset += length;
  }
  return 0;
}
int pf_process(pf_engine* engine, const float* input, float* left, float* right, uint32_t frames) {
  uint32_t offset, playing;
  return process_stems(engine, input, left, right, nullptr, nullptr, nullptr, frames, offset, playing);
}
int pf_process_stems(pf_engine* engine, const float* input, float* left, float* right, float* live_left, float* live_right, uint32_t frames) {
  uint32_t offset, playing;
  return pf_process_stems_with_song_span(engine, input, left, right, live_left, live_right, nullptr, frames, &offset, &playing);
}
int pf_process_stems_with_song_span(pf_engine* engine, const float* input, float* left, float* right,
                                    float* live_left, float* live_right, float* click, uint32_t frames,
                                    uint32_t* song_offset, uint32_t* song_frames) {
  const float* spans[] = {input, left, right, live_left, live_right, click};
  if (!song_offset || !song_frames || !disjoint_audio(spans, 6, frames)) return -1;
  return process_stems(engine, input, left, right, live_left, live_right, click, frames, *song_offset, *song_frames);
}
int pf_render_idle_monitor(pf_engine* engine, const float* input, float* left, float* right, uint32_t frames) {
  return pf_render_idle_monitor_voice(engine, PF_DEFAULT_PROFILE, input, left, right, frames);
}
int pf_render_idle_monitor_voice(pf_engine* engine, uint32_t profile, const float* input, float* left, float* right, uint32_t frames) {
  const float* spans[] = {input, left, right};
  if (!engine || engine->mode != PF_PRACTICE || running(engine) || !engine->microphone ||
      profile >= PF_VOICE_PROFILES || !engine->profiles[profile].rack || !disjoint_audio(spans, 3, frames)) return -1;
  render_voice(engine, profile, input, left, right, frames);
  return 0;
}
int pf_set_jiggle_thresholds(pf_engine* engine, double travel, double reversal) {
  if (!engine) return -1;
  if (!integer(travel) || !integer(reversal) || travel < 1 || travel > 32767 || reversal < 1 || reversal > travel)
    return fail(engine, PF_INVALID_PROGRAM, "Jiggle thresholds require integer travel 1..32767 and reversal 1..travel");
  if (travel != engine->jiggle_travel || reversal != engine->jiggle_reversal) {
    if (running(engine)) return fail(engine, PF_INVALID_PROGRAM, "Stop transport before configuring jiggle thresholds");
    engine->jiggle_travel = int(travel); engine->jiggle_reversal = int(reversal);
    if (engine->compiled) engine->compiled->jiggle_thresholds(int(travel), int(reversal));
  }
  engine->error_code = PF_OK; engine->error = "";
  return 0;
}
void pf_light_output(pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + PF_LIGHT_FIELDS, 0);
  if (!engine) return;
  if (engine->light_sequence == safe_frame) {
    std::copy(engine->light_image, engine->light_image + PF_LIGHT_FIELDS, out);
    out[PF_LIGHT_SEQUENCE] = safe_frame; return;
  }
  double clock[BT_S_COUNT]; bt_snapshot(engine->tracker, clock);
  double image[PF_LIGHT_FIELDS]{};
  image[PF_LIGHT_FORMAT] = PF_LIGHT_VERSION;
  image[PF_LIGHT_GENERATION] = engine->light_run + 1;
  image[PF_LIGHT_RUN] = engine->light_run;
  image[PF_LIGHT_EPOCH] = clock[BT_S_EPOCH];
  image[PF_LIGHT_TIMELINE] = clock[BT_S_REVISION];
  image[PF_LIGHT_FRAME] = clock[BT_S_FRAME];
  image[PF_LIGHT_RATE] = engine->rate;
  image[PF_LIGHT_COUNT_BEAT] = clock[BT_S_BEAT_ID] + clock[BT_S_PHASE];
  image[PF_LIGHT_RUNNING] = running(engine);
  image[PF_LIGHT_COUNT] = 1;
  image[PF_LIGHT_SAMPLES] = 1;
  double level = 0;
  bool capturing = engine->compiled && engine->compiled->recording(), playing = false;
  for (int id = 0; id < PF_CHANNELS; ++id) {
    double channel[PF_CHANNEL_FIELDS]; pf_channel_info(engine, id, channel);
    capturing = capturing || (!engine->compiled && recording(engine, id));
    playing = playing || channel[PF_CHANNEL_LOOPING] != 0;
  }
  if (!engine->compiled) for (int voice = 0; voice < ST_MAX_VOICES; ++voice) {
    double sample[ST_VOICE_FIELDS]; st_voice_info(engine->sampler, voice, sample);
    playing = playing || sample[ST_VOICE_CHANNEL] >= 0;
  }
  if (engine->cue_button_held) level = 1;
  else if (capturing || (engine->compiled && engine->compiled->cue_warning(engine->end))) {
    constexpr double tau = 6.2831853071795864769;
    level = .7 * (1 + std::cos(tau * clock[BT_S_PHASE])) / 2;
  } else if (playing) level = .7;
  image[PF_LIGHT_SAMPLES + PF_LIGHT_SAMPLE_LEVEL] = level;
  uint32_t light_count = 1;
  for (uint32_t input = 0; input < PF_INPUT_SWITCHES; ++input) {
    const auto& binding = engine->inputs.binding(input);
    const uint32_t rows = binding.kind == PF_INPUT_CUES ? binding.rows : 0;
    bool recording_rows = rows && engine->compiled && engine->compiled->recording_rows(rows), playing_rows = false;
    for (int row = 0; row < PF_CHANNELS; ++row) if (rows & (1u << row)) {
      double channel[PF_CHANNEL_FIELDS]; pf_channel_info(engine, row, channel);
      recording_rows = recording_rows || (!engine->compiled && recording(engine, row));
      playing_rows = playing_rows || channel[PF_CHANNEL_LOOPING] != 0;
    }
    double baseline = 0;
    if (input == performance_input::mushroom && (tuner_waits_for_mushroom(engine) || preflight_waits_for_mushroom(engine))) baseline = .7;
    else if (recording_rows || (rows && engine->compiled && engine->compiled->cue_warning(engine->end, rows)))
      baseline = .7 * (1 + std::cos(6.2831853071795864769 * clock[BT_S_PHASE])) / 2;
    else if (playing_rows) baseline = .7;
    auto* sample = image + PF_LIGHT_SAMPLES + light_count++ * PF_LIGHT_SAMPLE_FIELDS;
    sample[PF_LIGHT_SAMPLE_ID] = PF_INPUT_LIGHT_BASE + input;
    sample[PF_LIGHT_SAMPLE_LEVEL] = engine->inputs.physical_held(input) ? 1 : baseline;
    auto* baseline_sample = image + PF_LIGHT_SAMPLES + light_count++ * PF_LIGHT_SAMPLE_FIELDS;
    baseline_sample[PF_LIGHT_SAMPLE_ID] = PF_LIGHT_PHYSICAL_BASELINE_BASE + input;
    baseline_sample[PF_LIGHT_SAMPLE_LEVEL] = baseline;
  }
  image[PF_LIGHT_COUNT] = light_count;
  if (engine->light_sequence == 0 || std::memcmp(image, engine->light_image, sizeof(image))) {
    if (engine->light_sequence < safe_frame - 1) ++engine->light_sequence;
    else { engine->light_sequence = safe_frame; std::fill(image + PF_LIGHT_COUNT, image + PF_LIGHT_FIELDS, 0); }
    std::copy(image, image + PF_LIGHT_FIELDS, engine->light_image);
  }
  std::copy(engine->light_image, engine->light_image + PF_LIGHT_FIELDS, out);
  out[PF_LIGHT_SEQUENCE] = engine->light_sequence;
}
void pf_snapshot(const pf_engine* engine, double* out) {
  if (!out) return;
  std::fill(out, out + PF_FIELDS, 0);
  if (!engine) return;
  out[PF_PHASE] = engine->finishing_printed_run ? PF_PLAYING : engine->phase;
  out[PF_BAR_NUMBER] = engine->bar; out[PF_BEAT_NUMBER] = engine->beat;
  out[PF_COUNT_IN_REMAINING] = engine->count_remaining; out[PF_BPM] = engine->bpm;
  out[PF_START_BAR] = engine->start; out[PF_END_BAR] = engine->end; out[PF_LOOP] = engine->loop;
  out[PF_AUTOMATIC] = engine->automatic; out[PF_CLICK] = engine->mode == PF_PRACTICE ? engine->song_click : engine->generic_click;
  out[PF_SELECTED_CHANNEL] = engine->selected; out[PF_SEQUENCE] = engine->sequence;
  out[PF_COUNT_IN_BEATS] = engine->count_beats; out[PF_COUNT_IN_ELAPSED] = engine->count_elapsed;
  out[PF_POSITION_BEAT] = engine->position; out[PF_LAST_BEAT_ID] = engine->last_beat; out[PF_EPOCH] = engine->run_epoch;
  out[PF_BAR_COUNT] = engine->song ? engine->song->bars : 1; out[PF_BEATS_PER_BAR] = engine->beats_per_bar; out[PF_PROGRAM_LENGTH] = engine->song ? engine->song->length : 4;
  out[PF_MICROPHONE] = engine->microphone; out[PF_FRAME] = engine->processed;
  out[PF_CLOCK_BEAT_ID] = engine->clock_beat; out[PF_CLOCK_BEAT_FRAME] = engine->clock_frame;
  out[PF_ERROR] = engine->error_code; out[PF_CLICK_ENABLED] = click_enabled(engine);
  out[PF_TRACKER_DROPS] = engine->telemetry_drops; out[PF_EVENT_DROPS] = engine->event_drops;
  out[PF_PREFLIGHT_STAGE] = tuner_waits_for_mushroom(engine) ? PF_TUNER_AWAITING_DISMISSAL : pf_preflight_stage(engine);
  if (engine->bar_jump.armed() && can_dial_bar(engine)) {
    const auto target = engine->bar_jump.preview(nearest_transport_count(engine), engine->start, engine->end, engine->beats_per_bar);
    if (target) {
      out[PF_PENDING_BAR] = engine->start + target->count / engine->beats_per_bar;
      out[PF_PENDING_BEAT] = target->count % engine->beats_per_bar + 1;
    }
  }
}
void pf_channel_info(const pf_engine* engine, int id, double* out) {
  if (!out) return;
  std::fill(out, out + PF_CHANNEL_FIELDS, 0);
  if (!engine || !channel(id)) return;
  double settings[ST_CHANNEL_FIELDS]; st_channel_info(engine->sampler, id, settings);
  if (engine->compiled) {
    const auto info = engine->compiled->channel_info(id, engine->bpm);
    out[PF_CHANNEL_GAIN] = info.gain; out[PF_CHANNEL_MUTED] = info.muted;
    out[PF_CHANNEL_LOOPING] = info.looping; out[PF_CHANNEL_READY] = info.ready; out[PF_CHANNEL_STATUS] = info.status;
    out[PF_CHANNEL_LIGHT] = info.light; out[PF_CHANNEL_RELEASE_MS] = info.release_ms; out[PF_CHANNEL_PENDING_KIND] = info.pending;
    return;
  }
  bool active = st_is_looping(engine->sampler, id), ready = st_has(engine->sampler, id, -1), capture = recording(engine, id);
  const Pending& pending = engine->pending[id];
  int status = pending.present && pending.cue.kind == PF_ARM ? PF_ARMED
    : pending.present && (pending.cue.kind == PF_COMMIT || pending.cue.kind == PF_COMMIT_ARM) ? PF_STOPPING
    : capture ? PF_RECORDING : active ? PF_LOOPING : ready ? PF_READY : PF_EMPTY;
  int light = PF_OFF; double remaining = 0;
  if (active && pending.present && pending.cue.kind == PF_STOP) {
    remaining = std::max(0.0, ((pending.target - engine->clock_beat) * engine->rate * 60 / engine->bpm - (engine->processed - engine->clock_frame)) * 1000 / engine->rate);
    light = PF_RELEASING;
  } else if (active || pending.present || capture) light = PF_STEADY;
  else if (!engine->used[id] && current_cue(engine, id).kind != PF_NONE && current_cue(engine, id).kind != PF_UNSUPPORTED) light = PF_CUE;
  out[PF_CHANNEL_GAIN] = settings[ST_CHANNEL_GAIN]; out[PF_CHANNEL_MUTED] = settings[ST_CHANNEL_MUTED];
  out[PF_CHANNEL_LOOPING] = active; out[PF_CHANNEL_READY] = ready; out[PF_CHANNEL_STATUS] = status;
  out[PF_CHANNEL_LIGHT] = light; out[PF_CHANNEL_RELEASE_MS] = remaining;
  out[PF_CHANNEL_PENDING_KIND] = pending.present ? pending.cue.kind : PF_NONE;
}
uint32_t pf_drain_tracker_events(pf_engine* engine, double* out, uint32_t capacity) {
  if (!engine || !out) return 0;
  unsigned count = std::min(capacity, engine->telemetry_count);
  for (unsigned index = 0; index < count; ++index) std::copy(engine->telemetry[(engine->telemetry_head + index) % telemetry_capacity], engine->telemetry[(engine->telemetry_head + index) % telemetry_capacity] + BT_E_COUNT, out + index * BT_E_COUNT);
  engine->telemetry_head = (engine->telemetry_head + count) % telemetry_capacity; engine->telemetry_count -= count;
  return count;
}
uint32_t pf_drain_events(pf_engine* engine, double* out, uint32_t capacity) {
  if (!engine || !out) return 0;
  unsigned count = std::min(capacity, engine->event_count);
  for (unsigned index = 0; index < count; ++index) std::copy(engine->events[(engine->event_head + index) % PF_EVENT_CAPACITY], engine->events[(engine->event_head + index) % PF_EVENT_CAPACITY] + PF_EVENT_FIELDS, out + index * PF_EVENT_FIELDS);
  engine->event_head = (engine->event_head + count) % PF_EVENT_CAPACITY; engine->event_count -= count;
  return count;
}
int pf_trigger_count(const pf_engine* engine) { return engine ? engine->trigger_count : 0; }
void pf_trigger_info(const pf_engine* engine, int index, double* out) {
  if (!out) return;
  std::fill(out, out + 3, 0);
  if (!engine || index < 0 || index >= engine->trigger_count) return;
  const ProgramEvent& event = engine->triggers[index]; out[0] = event.beat; out[1] = event.channel; out[2] = event.gain;
}
}
