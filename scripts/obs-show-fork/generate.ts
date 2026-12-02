import { constants } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const title = "Weekends Never Ended - Program";
const canvas = { x: 1080, y: 810 };
const crt = "HDMI 4x3 Output";
const phoneName = "iPWN";
const facecamName = "Elgato Facecam MK.2";
const pt1Name = "Travoltathon Pt1";
const pt2Name = "Travoltathon Pt2";
const vampireName = "Vampire Humaniste - Emotions";
const batmanName = "Batman: The Movie";
const phoneScene = "Camera - Phone";
const facecamScene = "Camera - Facecam";

type Data = Record<string, unknown>;
type Point = { x: number; y: number };

function isObject(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): Data {
  if (!isObject(value)) throw new Error(`Expected an OBS object for ${label}`);
  return value;
}

function objects(value: unknown, label: string): Data[] {
  if (!Array.isArray(value) || !value.every(isObject)) {
    throw new Error(`Expected a list of OBS objects for ${label}`);
  }
  return value;
}

function named(values: Data[], name: string): Data {
  const matches = values.filter((value) => value.name === name);
  if (matches.length !== 1 || !matches[0]) throw new Error(`Expected exactly one OBS record named ${name}`);
  return matches[0];
}

function point(value: unknown, label: string): Point {
  const { x, y } = object(value, label);
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Expected finite coordinates for ${label}`);
  }
  return { x, y };
}

type Source = Data & { name: string; uuid: string; settings: Data };

function source(values: Data[], name: string, id: string): Source {
  const record = named(values, name);
  const { uuid } = record;
  if (record.id !== id || typeof uuid !== "string" || uuid.length === 0) {
    throw new Error(`Expected ${name} to be an OBS ${id} source with a UUID`);
  }
  return { ...record, uuid, name, settings: object(record.settings, name) };
}

function camera(values: Data[], name: string, id: string): Source {
  const record = source(values, name, id);
  const filter = named(objects(record.filters, `${name} filters`), "ISO Recording");
  if (filter.id !== "source_record_filter" || filter.enabled !== true) {
    throw new Error(`Expected an enabled Source Record ISO filter on ${name}`);
  }
  return { ...record, monitoring_type: 0, monitoring_enabled: false };
}

function media(values: Data[], name: string) {
  const record = source(values, name, "ffmpeg_source");
  const settings = record.settings;
  if (typeof settings.local_file !== "string" || !isAbsolute(settings.local_file) ||
      settings.is_local_file !== true || settings.looping !== false ||
      settings.restart_on_activate !== true || settings.clear_on_media_end !== false) {
    throw new Error(`Unexpected playback settings on ${name}`);
  }
  return {
    ...record,
    settings: { ...settings, local_file: settings.local_file },
    mixers: 0,
    monitoring_type: 0,
    monitoring_enabled: false,
  };
}

function sceneItem(items: Data[], input: Source): Data {
  const item = named(items, input.name);
  if (item.source_uuid !== input.uuid || typeof item.visible !== "boolean") {
    throw new Error(`Unexpected CRT scene item for ${input.name}`);
  }
  return item;
}

function onCanvas(item: Data, { id, visible, warm = false }: { id: number; visible: boolean; warm?: boolean }) {
  const pos = point(item.pos, "item position");
  const scale = point(item.scale, "item scale");
  const bounds = point(item.bounds, "item bounds");
  if (warm) pos.x += canvas.x * 2;

  // OBS v2 centers relative positions and normalizes both axes against canvas height.
  return {
    ...item,
    id,
    visible,
    locked: warm || item.locked,
    group_item_backup: false,
    pos,
    pos_rel: { x: (2 * pos.x - canvas.x) / canvas.y, y: (2 * pos.y - canvas.y) / canvas.y },
    scale,
    scale_ref: canvas,
    scale_rel: scale,
    bounds,
    bounds_rel: { x: 2 * bounds.x / canvas.y, y: 2 * bounds.y / canvas.y },
  };
}

function binding(number: number) {
  return [{ shift: true, control: true, key: `OBS_KEY_${number}` }];
}

async function requireFile(path: string) {
  if (!(await stat(path)).isFile()) throw new Error(`Expected a file at ${path}`);
  await access(path, constants.R_OK);
}

async function forkCollection(legacy: Data, lua: string, batmanPath: string) {
  if (legacy.version !== 2) throw new Error("Expected an OBS version 2 scene collection");
  const inputs = objects(legacy.sources, "sources");
  const group = source(objects(legacy.groups, "groups"), crt, "group");
  if (group.settings.cx !== canvas.x || group.settings.cy !== canvas.y) {
    throw new Error(`Expected the saved ${crt} group to be 1080x810`);
  }

  const crtItems = objects(group.settings.items, crt);
  const scene = source(inputs, "HDMI 4-3", "scene");
  const phone = camera(inputs, phoneName, "ndi_source");
  const facecam = camera(inputs, facecamName, "macos-avcapture");
  const pt1 = media(inputs, pt1Name);
  const pt2 = media(inputs, pt2Name);
  const vampire = media(inputs, vampireName);
  const phoneItem = sceneItem(crtItems, phone);
  const facecamItem = sceneItem(crtItems, facecam);
  const pt1Item = sceneItem(crtItems, pt1);
  const pt2Item = sceneItem(crtItems, pt2);
  const vampireItem = sceneItem(crtItems, vampire);
  await Promise.all([pt1, pt2, vampire].map(({ settings }) => requireFile(settings.local_file)));

  const batman = {
    ...pt1,
    name: batmanName,
    uuid: "8dd5353e-8400-415d-b6db-e08c8ec909ee",
    settings: { ...pt1.settings, local_file: batmanPath },
  };
  const batmanItem = {
    ...pt1Item,
    name: batman.name,
    source_uuid: batman.uuid,
    pos: { x: 0, y: 0 },
    bounds: canvas,
    bounds_type: 2, // OBS_BOUNDS_SCALE_INNER
    bounds_align: 0,
    bounds_crop: false,
    hide_transition: { duration: 0 },
  };

  function makeScene(name: string, uuid: string, cameraOnCanvas: string | null, clips: Array<{ item: Data; visible: boolean }>) {
    const items = [
      onCanvas(phoneItem, { id: 1, visible: true, warm: cameraOnCanvas !== phone.name }),
      onCanvas(facecamItem, { id: 2, visible: true, warm: cameraOnCanvas !== facecam.name }),
      ...clips.map(({ item, visible }, index) => onCanvas(item, { id: index + 3, visible })),
    ];
    return {
      ...scene,
      name,
      uuid,
      settings: { custom_size: false, id_counter: items.length, items },
      hotkeys: { "OBSBasic.SelectScene": [] },
      private_settings: {},
    };
  }

  const scenes = [
    makeScene(phoneScene, "68f9d656-e52a-49fc-a911-fbb205ab3040", phone.name, []),
    makeScene(facecamScene, "4405aa96-b178-41c1-8a77-b140799d9dc7", facecam.name, []),
    makeScene("Break - Travoltathon Pt1", "117149ee-ec2a-448d-8560-5d51cce6cd06", null, [
      { item: pt1Item, visible: true },
    ]),
    makeScene("Break - Travoltathon Pt2 + Vampire", "5859466d-1cbf-45a7-bc57-8de2fca45330", null, [
      { item: vampireItem, visible: false },
      { item: pt2Item, visible: true },
    ]),
    makeScene("Doors - Batman", "c684747d-9307-49a6-82fa-d73653491290", null, [
      { item: batmanItem, visible: true },
    ]),
  ];
  const topCamera = crtItems.findLast((item) =>
    (item.name === phone.name || item.name === facecam.name) && item.visible === true
  );
  const initialScene = topCamera?.name === facecam.name ? facecamScene : phoneScene;

  const projector = named(objects(legacy.saved_projectors, "saved projectors"), crt);
  if (projector.type !== 0 || typeof projector.monitor !== "number" ||
      !Number.isInteger(projector.monitor) || projector.monitor < 0) {
    throw new Error(`Expected a saved full-screen Source Projector for ${crt}`);
  }

  return {
    ...legacy,
    name: title,
    sources: [phone, facecam, pt1, pt2, vampire, batman, ...scenes],
    groups: [],
    scene_order: scenes.map(({ name }) => ({ name })),
    current_scene: initialScene,
    current_program_scene: initialScene,
    current_transition: "Fade",
    transition_duration: 500,
    saved_projectors: [{ ...projector, name: "", type: 3 }], // OBS ProjectorType::StudioProgram
    resolution: canvas,
    scaling_enabled: false,
    scaling_level: 0,
    scaling_off_x: 0,
    scaling_off_y: 0,
    modules: {
      "scripts-tool": [{
        path: lua,
        settings: {
          wne_phone: binding(1),
          wne_facecam: binding(2),
          wne_pt1: binding(3),
          wne_pt2: binding(4),
          wne_cameras: binding(5),
        },
      }],
    },
  };
}

function forkProfile(input: string) {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const line of input.split(/\r?\n/)) {
    const heading = line.match(/^\[([^\]]+)\]$/);
    if (heading?.[1]) {
      current = new Map();
      sections.set(heading[1], current);
      continue;
    }
    const assignment = line.match(/^([^=;#][^=]*)=(.*)$/);
    if (assignment?.[1] && assignment[2] !== undefined) {
      current?.set(assignment[1], assignment[2]);
    }
  }

  const general = sections.get("General");
  const video = sections.get("Video");
  if (!general?.get("Name") || !video ||
      !["BaseCX", "BaseCY", "OutputCX", "OutputCY"].every((key) => video.has(key))) {
    throw new Error("Expected an OBS basic.ini profile with General and Video settings");
  }
  general.set("Name", title);
  video.set("BaseCX", String(canvas.x));
  video.set("BaseCY", String(canvas.y));
  video.set("OutputCX", String(canvas.x));
  video.set("OutputCY", String(canvas.y));

  const included = ["General", "Video", "SimpleOutput", "Output", "AdvOut", "Audio", "Hotkeys"];
  return included.flatMap((name) => {
    const section = sections.get(name);
    if (!section) return [];
    return [`[${name}]`, ...Array.from(section, ([key, value]) => `${key}=${value}`), ""];
  }).join("\n");
}

const usage = "node --import tsx scripts/obs-show-fork/generate.ts --collection OLD.json --profile basic.ini --lua /absolute/install/path.lua --batman Batman.mp4 --output NEW_DIR";

async function main() {
  const { values } = parseArgs({
    options: {
      collection: { type: "string" },
      profile: { type: "string" },
      lua: { type: "string" },
      batman: { type: "string" },
      output: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  const { collection, profile, lua, batman, output } = values;
  if (!collection || !profile || !lua || !isAbsolute(lua) || !batman || !output) {
    throw new Error(usage);
  }

  const batmanPath = resolve(batman);
  const [savedCollection, savedProfile] = await Promise.all([
    readFile(collection, "utf8"),
    readFile(profile, "utf8"),
    requireFile(batmanPath),
  ]);
  const parsed: unknown = JSON.parse(savedCollection);
  const generatedCollection = await forkCollection(object(parsed, "scene collection"), lua, batmanPath);
  const generatedProfile = forkProfile(savedProfile);

  // Require a new staging directory and never replace an existing artifact.
  await mkdir(output, { mode: 0o700 });
  const profileDir = join(output, title);
  await mkdir(profileDir, { mode: 0o700 });
  const files = { flag: "wx", mode: 0o600 };
  await Promise.all([
    writeFile(join(output, `${title}.json`), `${JSON.stringify(generatedCollection, null, 2)}\n`, files),
    writeFile(join(profileDir, "basic.ini"), generatedProfile, files),
  ]);
  process.stdout.write(`Prepared the ${title} collection and profile in ${resolve(output)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
