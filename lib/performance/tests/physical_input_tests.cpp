#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <vector>

#include "performance_engine.h"

namespace {
void require(bool valid, const char* message) {
  if (!valid) {
    std::cerr << message << '\n';
    std::abort();
  }
}
void ok(pf_engine* engine, int result) {
  if (result < 0) {
    std::cerr << pf_error(engine) << '\n';
    std::abort();
  }
}
struct Engine {
  pf_engine* value = pf_create(8000, PF_PRACTICE, 32, 30, 4);
  Engine() { require(value, "engine creation"); }
  ~Engine() { pf_destroy(value); }
  operator pf_engine*() const { return value; }
};
std::array<double, PF_INPUT_INFO_FIELDS> info(pf_engine* engine) {
  std::array<double, PF_INPUT_INFO_FIELDS> result;
  result.fill(-123);
  pf_input_info(engine, result.data());
  return result;
}
std::array<double, PF_LIGHT_FIELDS> lights(pf_engine* engine) {
  std::array<double, PF_LIGHT_FIELDS> result{};
  pf_light_output(engine, result.data());
  return result;
}
double level(pf_engine* engine, int id) {
  auto image = lights(engine);
  for (int index = 0; index < image[PF_LIGHT_COUNT]; ++index) {
    auto* row = image.data() + PF_LIGHT_SAMPLES + index * PF_LIGHT_SAMPLE_FIELDS;
    if (row[PF_LIGHT_SAMPLE_ID] == id) return row[PF_LIGHT_SAMPLE_LEVEL];
  }
  return -1;
}
std::vector<double> empty_program(std::initializer_list<double> bindings = {}, int beats_per_bar = 4) {
  std::vector<double> data{PF_COMPILED_MAGIC, PF_COMPILED_VERSION, double(beats_per_bar), 6, 120, 6, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3};
  data.push_back(PF_INPUT_MAGIC);
  data.push_back(bindings.size() / PF_INPUT_BINDING_FIELDS);
  data.insert(data.end(), bindings);
  return data;
}
void load(pf_engine* engine, const std::vector<double>& data) {
  ok(engine, pf_configure_compiled(engine, data.data(), uint32_t(data.size())));
}
double generation(pf_engine* engine) { return info(engine)[PF_INPUT_GENERATION]; }
void attach(pf_engine* engine, int slot, int session, int kind, uint32_t released, uint32_t held = 0) {
  ok(engine, pf_input_attach(engine, slot, session, generation(engine), kind, released, held));
}
void event(pf_engine* engine, int slot, int session, int sequence, int input, double value) {
  ok(engine, pf_input_event(engine, slot, session, generation(engine), sequence, input, value));
}
void render(pf_engine* engine, uint32_t frames = 32) {
  std::array<float, 128> input{}, left{}, right{};
  input.fill(.25f);
  require(frames <= input.size(), "render bound");
  ok(engine, pf_process(engine, input.data(), left.data(), right.data(), frames));
}
void until(pf_engine* engine, int bar, int beat = 1) {
  double snapshot[PF_FIELDS];
  for (int attempt = 0; attempt < 16000; ++attempt) {
    pf_snapshot(engine, snapshot);
    if (snapshot[PF_PHASE] == PF_PLAYING && snapshot[PF_BAR_NUMBER] == bar && snapshot[PF_BEAT_NUMBER] == beat) return;
    render(engine);
  }
  require(false, "transport target reached");
}
void start(pf_engine* engine) {
  ok(engine, pf_set_microphone(engine, 1));
  ok(engine, pf_start(engine, 120, 1, 1, 6, 0, 0));
}
bool playing(pf_engine* engine, int take) {
  double data[PF_TAKE_FIELDS];
  pf_compiled_take_info(engine, take, data);
  return data[PF_TAKE_PLAYBACK_STATE] == 1;
}
std::vector<double> held_program(bool grouped_failure) {
  const int cue_count = grouped_failure ? 7 : 6;
  std::vector<double> data{
      PF_COMPILED_MAGIC, PF_COMPILED_VERSION, 4, 6, 120, 6, 25, 25, 2, double(cue_count), 2, 0, 0, 1, 2, 3};
  const double takes[]{0, 1, 0, 2, 0, 1, 2, 0, 0, 1, 2, 0, 3, 0, 1, 3, 0, 1};
  data.insert(data.end(), std::begin(takes), std::end(takes));
  auto cue = [&](int button, int voice, int bar, int kind, int timing, int take, int commit, int selection,
                 int mode = PF_LOOP_MODE, int group = -1) {
    const double row[]{double(button),
                       double(voice),
                       double(bar),
                       -1,
                       double(kind),
                       double(timing),
                       0,
                       double(take),
                       double(commit),
                       double(selection),
                       0,
                       double(kind == PF_COMMIT ? PF_STORE_ONLY : PF_AUTOPLAY),
                       double(mode),
                       0,
                       double(group),
                       0};
    data.insert(data.end(), std::begin(row), std::end(row));
  };
  cue(0, 0, 0, PF_ARM, 1, 0, -1, -1);
  cue(0, 0, 1, PF_COMMIT, 1, -1, 0, 0);
  cue(0, 0, 3, PF_PLAY, 0, -1, -1, 0, PF_HELD_MODE);
  cue(1, 1, 3, PF_PLAY, 0, -1, -1, 1, PF_GATED_MODE, grouped_failure ? 1 : -1);
  if (grouped_failure) cue(1, 1, 3, PF_STOP, 0, -1, -1, -1, PF_LOOP_MODE, 1);
  cue(1, 1, 1, PF_ARM, 1, 1, -1, -1);
  cue(1, 1, 2, PF_COMMIT, 1, -1, 1, 1);
  const double members[]{0, 0, 1, 1, 1, 1};
  data.insert(data.end(), std::begin(members), std::end(members));
  const double bindings[]{PF_INPUT_MAGIC, 2, 0, PF_INPUT_CUES, 1, 1, PF_INPUT_CUES, 2};
  data.insert(data.end(), std::begin(bindings), std::end(bindings));
  return data;
}
void prepare_first_take(pf_engine* engine) {
  ok(engine, pf_set_microphone(engine, 1));
  ok(engine, pf_start(engine, 120, 1, 1, 1, 0, 0));
  until(engine, 1, 4);
  for (int block = 0; block < 32; ++block) render(engine, 128);
  ok(engine, pf_start(engine, 120, 0, 3, 6, 0, 0));
  until(engine, 3);
}
bool take_ready(pf_engine* engine, int take) {
  double data[PF_TAKE_FIELDS];
  pf_compiled_take_info(engine, take, data);
  return data[PF_TAKE_READY] == 1;
}
void pedal_bar_jump_cues_an_immediate_downbeat() {
  Engine engine;
  load(engine, empty_program());
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  start(engine);
  until(engine, 2, 2);
  const auto snapshot = [&] {
    std::array<double, PF_FIELDS> values{};
    pf_snapshot(engine, values.data());
    return values;
  };
  int sequence = 0;
  const auto input = [&](int id, double value) { event(engine, 0, 1, ++sequence, id, value); };

  const auto initial = snapshot();
  input(4, 1);
  require(snapshot()[PF_PENDING_BAR] == 0, "a new press has no jump preview");
  for (int block = 0; block < 21; ++block) render(engine, 128);
  render(engine, 111);
  require(snapshot()[PF_PENDING_BAR] == 0, "the preview stays hidden through the first 2799 frames");
  render(engine, 1);
  require(snapshot()[PF_PENDING_BAR] == 2 && snapshot()[PF_PENDING_BEAT] == 1, "350 ms arms the pinned bar preview");
  until(engine, 3, 1);
  input(7, 47);
  require(snapshot()[PF_PENDING_BAR] == 2 && snapshot()[PF_BAR_NUMBER] == 3, "clock and fine motion leave the preview pinned across a real bar change");
  input(7, 1);
  require(snapshot()[PF_PENDING_BAR] == 3 && snapshot()[PF_BAR_NUMBER] == 3, "clockwise movement advances the preview from its pinned bar");
  until(engine, 3, 2);
  input(6, -96);
  require(snapshot()[PF_PENDING_BAR] == 1 && snapshot()[PF_BEAT_NUMBER] == 2, "counterclockwise movement previews an earlier bar without seeking");
  const auto held = snapshot();
  input(4, 0);
  const auto landed = snapshot();
  require(landed[PF_PENDING_BAR] == 0 && landed[PF_BAR_NUMBER] == 1 && landed[PF_BEAT_NUMBER] == 1, "release lands on the preview downbeat");
  require(landed[PF_CLOCK_BEAT_FRAME] == held[PF_FRAME] && landed[PF_LAST_BEAT_ID] == held[PF_LAST_BEAT_ID] + 1
    && landed[PF_EPOCH] == initial[PF_EPOCH] && landed[PF_BPM] == initial[PF_BPM], "release reanchors the next crossing without changing epoch or tempo");
  double tempo[PF_TEMPO_FIELDS];
  pf_tempo_info(engine, tempo);
  require(tempo[PF_TEMPO_COUNT] == 0, "dialing never contributes tempo evidence");
  until(engine, 1, 2);
  input(4, 1);
  for (int block = 0; block < 22; ++block) render(engine, 128);
  input(7, 96);
  require(snapshot()[PF_PENDING_BAR] == 3, "preview armed before device detach");
  ok(engine, pf_input_revoke(engine, 0, 1));
  require(snapshot()[PF_PENDING_BAR] == 0 && snapshot()[PF_BAR_NUMBER] == 1, "device detach cancels the preview");
  attach(engine, 0, 2, PF_INPUT_PHYSICAL, 47, 16);
  event(engine, 0, 2, 1, 4, 0);
  require(snapshot()[PF_BAR_NUMBER] == 1 && snapshot()[PF_BEAT_NUMBER] == 2, "release after device reattach cannot commit a stale preview");
  event(engine, 0, 2, 2, 4, 1);
  render(engine, 128);
  event(engine, 0, 2, 3, 4, 0);
  pf_tempo_info(engine, tempo);
  require(tempo[PF_TEMPO_COUNT] == 1 && snapshot()[PF_PENDING_BAR] == 0, "a normal tap still provides tempo evidence");
}
void pedal_pads_shift_counts_in_both_meters() {
  for (int meter : {4, 6}) {
    Engine engine;
    load(engine, empty_program({0, PF_INPUT_CUES, 1, 2, PF_INPUT_CUES, 4}, meter));
    attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
    start(engine);
    until(engine, 2, 1);
    const auto snapshot = [&] {
      std::array<double, PF_FIELDS> values{};
      pf_snapshot(engine, values.data());
      return values;
    };
    int sequence = 0;
    const auto input = [&](int id, double value) { event(engine, 0, 1, ++sequence, id, value); };
    input(4, 1);
    input(0, 1); input(0, 0);
    input(7, 48);
    input(4, 0);
    double taps[PF_TEMPO_FIELDS];
    pf_tempo_info(engine, taps);
    require(taps[PF_TEMPO_COUNT] == 1 && snapshot()[PF_PENDING_BAR] == 0, "an unarmed kick remains a tempo tap with no jump");
    input(4, 1);
    for (int block = 0; block < 22; ++block) render(engine, 128);
    require(snapshot()[PF_BEAT_NUMBER] == 1, "the second beat has not sounded yet");
    input(0, 1); input(0, 0);
    require(snapshot()[PF_PENDING_BAR] == 2 && snapshot()[PF_PENDING_BEAT] == 1, "L1 previews the previous count");
    input(4, 0);
    require(snapshot()[PF_BAR_NUMBER] == 2 && snapshot()[PF_BEAT_NUMBER] == 1 && snapshot()[PF_PENDING_BAR] == 0,
      "a release before the next click uses the nearest beat, then lands one count earlier");
    input(4, 1);
    for (int block = 0; block < 22; ++block) render(engine, 128);
    until(engine, 2, meter);
    input(2, 1); input(2, 0);
    require(snapshot()[PF_PENDING_BAR] == 3 && snapshot()[PF_PENDING_BEAT] == 1, "R1 previews across the meter's barline");
    input(4, 0);
    require(snapshot()[PF_BAR_NUMBER] == 3 && snapshot()[PF_BEAT_NUMBER] == 1, "R1 lands across the barline");
    input(4, 1);
    for (int block = 0; block < 22; ++block) render(engine, 128);
    input(7, 48);
    input(2, 1); input(2, 0);
    require(snapshot()[PF_PENDING_BAR] == 4 && snapshot()[PF_PENDING_BEAT] == 2, "spinner and pad offsets can be combined");
    input(4, 0);
    require(snapshot()[PF_BAR_NUMBER] == 4 && snapshot()[PF_BEAT_NUMBER] == 2, "the combined jump lands on the selected count");
  }
}
void bar_jump_preserves_an_unfinished_capture() {
  Engine engine;
  load(engine, held_program(false));
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  start(engine);
  event(engine, 0, 1, 1, 0, 1);
  until(engine, 1);
  event(engine, 0, 1, 2, 4, 1);
  for (int block = 0; block < 22; ++block) render(engine, 128);
  event(engine, 0, 1, 3, 7, 96);
  event(engine, 0, 1, 4, 4, 0);
  double state[PF_FIELDS], channel[PF_CHANNEL_FIELDS];
  pf_snapshot(engine, state);
  pf_channel_info(engine, 0, channel);
  require(state[PF_PENDING_BAR] == 0 && state[PF_BAR_NUMBER] == 1 && state[PF_ERROR] == PF_CAPTURE_BUSY
    && channel[PF_CHANNEL_STATUS] == PF_RECORDING, "an active capture rejects the jump while acknowledging the physical release");
}
void dedicated_pedal_checks() {
  Engine engine;
  load(engine, empty_program({4, PF_INPUT_PANIC, 0}));
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  event(engine, 0, 1, 1, 4, 1);
  event(engine, 0, 1, 2, 4, 0);
  start(engine);
  event(engine, 0, 1, 3, 4, 1);
  event(engine, 0, 1, 4, 4, 1);
  event(engine, 0, 1, 5, 4, 0);
  double tempo[PF_TEMPO_FIELDS];
  pf_tempo_info(engine, tempo);
  require(tempo[PF_TEMPO_COUNT] == 1 && tempo[PF_TEMPO_SOURCE] == 0, "pedal taps tempo once per fresh press regardless of song bindings");
}
void pedal_tempo_waits_for_the_next_downbeat(int count_in, bool cancel) {
  Engine engine;
  load(engine, empty_program());
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  ok(engine, pf_start(engine, 98, count_in, 1, 6, 0, 0));
  auto advance = [&](uint32_t frames) {
    while (frames) {
      const auto size = std::min(frames, 128u);
      render(engine, size);
      frames -= size;
    }
  };
  std::array<double, PF_FIELDS> state{};
  std::array<double, PF_TEMPO_FIELDS> tempo{};
  std::array<double, BT_S_COUNT> clock{};
  advance(5000);
  ok(engine, pf_control(engine, 6, 0, nullptr, 0));
  advance(1000);
  event(engine, 0, 1, 1, 4, 1);
  event(engine, 0, 1, 2, 4, 0);
  pf_tempo_info(engine, tempo.data());
  require(tempo[PF_TEMPO_ESTIMATED] == 0, "pedal intervals exclude prior nonphysical tempo evidence");
  advance(5000);
  event(engine, 0, 1, 3, 4, 1);
  event(engine, 0, 1, 4, 4, 0);
  pf_tempo_info(engine, tempo.data());
  require(tempo[PF_TEMPO_ESTIMATED] == 1 && tempo[PF_TEMPO_BPM] == 96, "second kick observes the pending tempo");
  advance(128);
  event(engine, 0, 1, 5, 4, 1);
  event(engine, 0, 1, 6, 4, 0);
  pf_tempo_info(engine, tempo.data());
  require(tempo[PF_TEMPO_COUNT] == 3 && tempo[PF_TEMPO_BPM] == 96, "bounce leaves the queued estimate intact");
  if (cancel) {
    pf_stop(engine);
    ok(engine, pf_start(engine, 98, 1, 1, 6, 0, 0));
    advance(30000);
    pf_snapshot(engine, state.data());
    require(state[PF_BPM] == 98, "stop retires the pending tempo");
    return;
  }

  const double downbeat = 5 * 8000.0 * 60 / 98;
  advance(uint32_t(std::floor(downbeat)) - 11128);
  pf_snapshot(engine, state.data());
  bt_snapshot(pf_tracker(engine), clock.data());
  require(state[PF_BEAT_NUMBER] == 4 && state[PF_BPM] == 98 && clock[BT_S_BPM] == 98,
          "the last frame of the current bar keeps the old tempo");
  advance(1);
  pf_snapshot(engine, state.data());
  bt_snapshot(pf_tracker(engine), clock.data());
  require(state[PF_BEAT_NUMBER] == 1 && state[PF_BPM] == 96 && clock[BT_S_BPM] == 96,
          "the following bar uses the pedal estimate immediately");
  require(state[PF_PHASE] == (count_in == 2 ? PF_COUNT_IN : PF_PLAYING), "the tempo transition preserves transport");
  if (count_in == 0) require(state[PF_BAR_NUMBER] == 2, "the pedal takes effect on the next song bar");
  require(std::abs(clock[BT_S_NEXT_BEAT_FRAME] - (downbeat + 5000)) < 1e-7,
          "the fractional sample after the downbeat uses the new interval");
}
void six_eighth_note_pedal_taps_keep_the_written_bar() {
  Engine engine;
  load(engine, empty_program({}, 6));
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  ok(engine, pf_start(engine, 150, 0, 1, 6, 0, 0));
  auto advance = [&](uint32_t frames) {
    while (frames) {
      const auto size = std::min(frames, 128u);
      render(engine, size);
      frames -= size;
    }
  };
  std::array<double, PF_FIELDS> state{};
  std::array<double, PF_TEMPO_FIELDS> tempo{};
  std::array<double, BT_S_COUNT> clock{};
  constexpr unsigned frames_per_written_count = 3200;
  advance(2 * frames_per_written_count + 1);
  pf_snapshot(engine, state.data());
  require(state[PF_BAR_NUMBER] == 1 && state[PF_BEAT_NUMBER] == 2,
    "the first eighth-note pedal tap can occur on count two");
  bt_snapshot(pf_tracker(engine), clock.data());
  const double epoch = clock[BT_S_EPOCH];
  const double phase = clock[BT_S_PHASE];
  for (int tap = 0; tap < 6; ++tap) {
    event(engine, 0, 1, 2 * tap + 1, 4, 1);
    event(engine, 0, 1, 2 * tap + 2, 4, 0);
    pf_snapshot(engine, state.data());
    require(state[PF_BAR_NUMBER] == (tap == 5 ? 2 : 1) && state[PF_BEAT_NUMBER] == (tap == 5 ? 1 : tap + 2),
      "each tap follows the next written count across the bar line");
    pf_tempo_info(engine, tempo.data());
    bt_snapshot(pf_tracker(engine), clock.data());
    require(tempo[PF_TEMPO_COUNT] == tap + 1 && clock[BT_S_EPOCH] == epoch,
      "every numbered eighth-note pedal tap is counted without restarting the clock");
    if (tap == 0) require(!tempo[PF_TEMPO_ESTIMATED] && clock[BT_S_PHASE] == phase,
      "the first pedal tap does not infer a downbeat or reset phase");
    else require(tempo[PF_TEMPO_ESTIMATED] && tempo[PF_TEMPO_BPM] == 150,
      "150 eighth notes per minute estimates 150 chart counts, without a dotted-quarter conversion");
    if (tap < 5) advance(frames_per_written_count);
  }
  require(state[PF_BEATS_PER_BAR] == 6, "each written bar retains six counts");
}
void six_eighth_tempo_applies_on_the_next_pulse(int count_in, bool second_half, bool loop) {
  Engine engine;
  load(engine, empty_program({}, 6));
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  ok(engine, pf_start(engine, 98, count_in, 1, loop ? 1 : 6, loop, 0));
  auto advance = [&](uint32_t frames) {
    while (frames) {
      const auto size = std::min(frames, 128u);
      render(engine, size);
      frames -= size;
    }
  };
  const uint32_t first_tap = second_half ? 20000 : 6000;
  advance(first_tap);
  event(engine, 0, 1, 1, 4, 1);
  event(engine, 0, 1, 2, 4, 0);
  advance(5000);
  event(engine, 0, 1, 3, 4, 1);
  event(engine, 0, 1, 4, 4, 0);

  std::array<double, PF_FIELDS> state{};
  std::array<double, BT_S_COUNT> clock{};
  const double crossing = (second_half ? 7 : 4) * 8000.0 * 60 / 98;
  advance(uint32_t(std::floor(crossing)) - first_tap - 5000);
  pf_snapshot(engine, state.data());
  bt_snapshot(pf_tracker(engine), clock.data());
  const double epoch = clock[BT_S_EPOCH];
  const double beat_id = state[PF_CLOCK_BEAT_ID];
  require(state[PF_BEAT_NUMBER] == (second_half ? 6 : 3) && state[PF_BPM] == 98,
    "6/8 keeps its old tempo up to the next dotted-quarter pulse");

  advance(1);
  pf_snapshot(engine, state.data());
  bt_snapshot(pf_tracker(engine), clock.data());
  require(state[PF_BEAT_NUMBER] == (second_half ? 1 : 4) && state[PF_BPM] == 96 && clock[BT_S_BPM] == 96,
    "6/8 applies the pedal estimate on count four or the following count one");
  require(clock[BT_S_EPOCH] == epoch && state[PF_CLOCK_BEAT_ID] == beat_id + 1,
    "applying the estimate does not reset the epoch or skip a count");
  require(state[PF_PHASE] == (count_in && !second_half ? PF_COUNT_IN : PF_PLAYING)
    && state[PF_BAR_NUMBER] == (count_in ? (second_half ? 1 : -1) : (second_half && !loop ? 2 : 1)),
    "the tempo boundary preserves the count-in, written measure, and loop wrap");
  require(std::abs(clock[BT_S_NEXT_BEAT_FRAME] - (crossing + 5000)) < 1e-7,
    "the following eighth note is one full interval at the new tempo");
}
void mushroom_capture_checks(bool pending, bool second_press) {
  Engine engine;
  load(engine, held_program(false));
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  start(engine);
  until(engine, 1);
  if (!pending) {
    until(engine, 2);
    require(take_ready(engine, 0), "first take is committed before mushroom recovery");
  }
  require(pf_input_is_panic(engine, 0, 1, generation(engine), 1, 5, 1) == 0, "armed or recording take uses recovery");
  event(engine, 0, 1, 1, 5, 1);
  event(engine, 0, 1, 2, 5, 1);
  event(engine, 0, 1, 3, 5, 0);
  if (second_press) {
    require(pf_input_is_panic(engine, 0, 1, generation(engine), 4, 5, 1) == 1, "second fresh press is panic");
    event(engine, 0, 1, 4, 5, 1);
    double snapshot[PF_FIELDS];
    pf_snapshot(engine, snapshot);
    require(snapshot[PF_PHASE] == PF_IDLE, "second press stops transport");
    return;
  }
  until(engine, 6, 4);
  require(!take_ready(engine, 1), "canceled draft never commits");
  until(engine, 1);
  if (!pending) require(take_ready(engine, 0), "queued wrap preserves committed audio");
  until(engine, 6, 4);
  double snapshot[PF_FIELDS];
  for (int i = 0; i < 256; ++i) render(engine);
  pf_snapshot(engine, snapshot);
  require(snapshot[PF_PHASE] == PF_ENDED, "one-shot restart does not enable range looping");
}
void unbound_light_checks() {
  Engine engine;
  load(engine, empty_program());
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 63);
  for (int input = 0; input < 6; ++input)
    require(level(engine, PF_INPUT_LIGHT_BASE + input) == 0, "unbound controls publish an off baseline");
  for (int input = 0; input < 4; ++input) event(engine, 0, 1, input + 1, input, 1);
  for (int input = 0; input < 4; ++input) {
    require(level(engine, PF_INPUT_LIGHT_BASE + input) == 1, "four unbound arcade buttons light simultaneously");
    require(level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE + input) == 0, "physical-only baseline excludes the held override");
  }
  event(engine, 0, 1, 5, 1, 0);
  require(level(engine, PF_INPUT_LIGHT_BASE + 1) == 0, "released unbound button restores its off baseline");
  for (int input : {0, 2, 3})
    require(level(engine, PF_INPUT_LIGHT_BASE + input) == 1, "one release preserves other held lights");
  event(engine, 0, 1, 6, 4, 1);
  event(engine, 0, 1, 7, 5, 1);
  require(level(engine, PF_INPUT_LIGHT_BASE + 4) == 1 && level(engine, PF_INPUT_LIGHT_BASE + 5) == 1,
          "pedal and mushroom observations are independent of musical bindings");
  ok(engine, pf_input_revoke(engine, 0, 1));
  for (int input = 0; input < 6; ++input)
    require(level(engine, PF_INPUT_LIGHT_BASE + input) == 0, "revoke clears only physical held overrides");
}
void sequenced_baseline_while_held() {
  Engine engine;
  std::vector<double> data{PF_COMPILED_MAGIC, PF_COMPILED_VERSION, 4, 5, 120, 5, 25, 25,
    1, 3, 1, 0, 0, 1, 2, 3, 0, 2, 0, 3, 0, 1, 3, 0, 0};
  const double cues[][11]{{0, 0, 1, -1, PF_ARM, 1, 0, 0, -1, -1, 0},
    {0, 0, 2, -1, PF_COMMIT, 1, 0, -1, 0, 0, 0},
    {0, 0, 4, 2, PF_STOP, 0, 0, -1, -1, -1, 0}};
  for (const auto& cue : cues) {
    data.insert(data.end(), std::begin(cue), std::end(cue));
    const double policy[]{PF_AUTOPLAY, PF_LOOP_MODE, 0, -1, 0};
    data.insert(data.end(), std::begin(policy), std::end(policy));
  }
  const double selection_and_binding[]{0, 0, 1, PF_INPUT_MAGIC, 1, 0, PF_INPUT_CUES, 1};
  data.insert(data.end(), std::begin(selection_and_binding), std::end(selection_and_binding));
  load(engine, data); ok(engine, pf_set_microphone(engine, 1));
  ok(engine, pf_start(engine, 120, 1, 1, 5, 0, 0));
  until(engine, 1); ok(engine, pf_control(engine, 0, 0, nullptr, 0));
  bool recording = false;
  for (int attempt = 0; attempt < 1000; ++attempt) {
    double channel[PF_CHANNEL_FIELDS]; pf_channel_info(engine, 0, channel);
    if (channel[PF_CHANNEL_STATUS] == PF_RECORDING) { recording = true; break; }
    render(engine);
  }
  require(recording, "compiled capture begins for baseline witness");
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 0, 1);
  const double first = level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE);
  require(level(engine, PF_INPUT_LIGHT_BASE) == 1 && first <= .7, "held image and sequenced baseline are independent");
  for (int step = 0; step < 8; ++step) render(engine, 128);
  const double second = level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE);
  require(std::abs(second - first) > .1 && level(engine, PF_INPUT_LIGHT_BASE) == 1,
          "recording pulse keeps advancing behind a held physical button");
  event(engine, 0, 1, 1, 0, 0);
  require(level(engine, PF_INPUT_LIGHT_BASE) == level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE),
          "held release restores the current native recording pulse");
  until(engine, 2); ok(engine, pf_control(engine, 0, 0, nullptr, 0)); until(engine, 3);
  attach(engine, 1, 2, PF_INPUT_PHYSICAL, 0, 1);
  require(level(engine, PF_INPUT_LIGHT_BASE) == 1 && level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE) == .7,
          "held playback retains the seventy-percent baseline");
  event(engine, 1, 2, 1, 0, 0);
  require(level(engine, PF_INPUT_LIGHT_BASE) == .7, "held playback release restores seventy percent");
}

void exhaustive_held_image_checks() {
  Engine engine;
  load(engine, empty_program());
  int session = 0;
  for (uint32_t first = 0; first < 64; ++first) for (uint32_t second = 0; second < 64; ++second) {
    const int first_session = ++session, second_session = ++session;
    attach(engine, 0, first_session, PF_INPUT_PHYSICAL, 63 ^ first, first);
    attach(engine, 1, second_session, PF_INPUT_PHYSICAL, 63 ^ second, second);
    for (int input = 0; input < 6; ++input) {
      require(level(engine, PF_INPUT_LIGHT_BASE + input) == double(((first | second) >> input) & 1),
              "all 4096 two-source held combinations preserve six independent light levels");
      require(level(engine, PF_LIGHT_PHYSICAL_BASELINE_BASE + input) == 0,
              "all held combinations preserve independent sequenced-only baselines");
    }
    ok(engine, pf_input_revoke(engine, 0, first_session));
    for (int input = 0; input < 6; ++input)
      require(level(engine, PF_INPUT_LIGHT_BASE + input) == double((second >> input) & 1),
              "source revoke preserves every other source held combination");
    ok(engine, pf_input_revoke(engine, 1, second_session));
  }
}
void identified_input_events() {
  Engine engine;
  load(engine, empty_program());
  attach(engine, 3, 10, PF_INPUT_PHYSICAL, 1);
  const double binding_generation = generation(engine);
  std::array<double, PF_EVENT_FIELDS * PF_EVENT_CAPACITY> events{};
  pf_drain_events(engine, events.data(), PF_EVENT_CAPACITY);
  event(engine, 3, 10, 1, 0, 1);
  event(engine, 3, 10, 2, 0, 1);
  require(pf_input_event(engine, 3, 10, binding_generation, 1, 0, 0) < 0, "stale edge rejected");
  event(engine, 3, 10, 3, 0, 0);
  event(engine, 3, 10, 4, 7, -24);
  event(engine, 3, 10, 5, 7, 0);
  const auto count = pf_drain_events(engine, events.data(), PF_EVENT_CAPACITY);
  const std::array<int, 3> sequences{1, 3, 4}, edges{1, 2, 3}, controls{0, 0, 7}, values{1, 0, -24};
  unsigned index = 0;
  for (uint32_t n = 0; n < count; ++n) {
    const auto* row = events.data() + n * PF_EVENT_FIELDS;
    require(row[PF_EVENT_TYPE] != PF_CONTROL, "observation-only knob motion does not trigger a musical control");
    if (row[PF_EVENT_TYPE] != PF_IDENTIFIED_INPUT) continue;
    require(index < sequences.size(), "repeat or stale input must not become a new identified edge");
    require(row[PF_EVENT_INPUT_SLOT] == 3 && row[PF_EVENT_INPUT_SESSION] == 10 &&
            row[PF_EVENT_INPUT_KIND] == PF_INPUT_PHYSICAL && row[PF_EVENT_INPUT_GENERATION] == binding_generation,
            "exact source lease retained");
    require(row[PF_EVENT_INPUT_SEQUENCE] == sequences[index] && row[PF_EVENT_INPUT_EDGE] == edges[index] &&
            row[PF_EVENT_CONTROL] == controls[index] && row[PF_EVENT_VALUE] == values[index] &&
            row[PF_EVENT_FRAME] == 0 && row[PF_EVENT_RATE] == 8000 && row[PF_EVENT_ERROR] == PF_OK,
            "native timestamp and admitted unassigned button/knob edge retained");
    ++index;
  }
  require(index == sequences.size(), "press, release, and signed rotation are independently observed");
}
void announced_cue_events() {
  Engine engine;
  auto data = held_program(false);
  const int timed_index = 2;
  const auto offset = PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + timed_index * PF_COMPILED_CUE_FIELDS;
  data[offset + 3] = 0;
  load(engine, data);
  start(engine);
  until(engine, 3, 2);
  std::array<double, PF_EVENT_FIELDS * PF_EVENT_CAPACITY> events{};
  const auto count = pf_drain_events(engine, events.data(), PF_EVENT_CAPACITY);
  int lead_in = 0, timed = 0;
  for (uint32_t n = 0; n < count; ++n) {
    const auto* row = events.data() + n * PF_EVENT_FIELDS;
    if (row[PF_EVENT_TYPE] != PF_CUE_ENTER) continue;
    if (row[PF_EVENT_CUE] == 0) {
      require(row[PF_EVENT_CONTROL] == 0 && row[PF_EVENT_FRAME] == row[PF_EVENT_VALUE],
              "whole-bar cue opens on its native frame");
      ++lead_in;
    } else if (row[PF_EVENT_CUE] == timed_index) {
      const double warning = row[PF_EVENT_VALUE] - row[PF_EVENT_FRAME];
      require(row[PF_EVENT_CONTROL] == 0 && warning >= 7967 && warning <= 8001,
              "timed cue opens two beats before its native target, within one rendered block");
      ++timed;
    }
  }
  require(lead_in == 1 && timed == 1, "cue entries publish once per native warning window");
}
void protocol_checks() {
  Engine engine;
  load(engine, empty_program({0, PF_INPUT_CUES, 1, 1, PF_INPUT_CUES, 2, 5, PF_INPUT_PANIC, 0}));
  const auto first = generation(engine);
  attach(engine, 0, 10, PF_INPUT_PHYSICAL, 1, 2);
  require(level(engine, 257) == 0 && level(engine, 258) == 1, "independent physical held image");
  event(engine, 0, 10, 1, 1, 0);
  require(level(engine, 258) == 0, "initial held release clears barrier without action");
  event(engine, 0, 10, 100, 1, 1);
  require(level(engine, 258) == 1, "valid sequence jumps and fresh held edge");
  require(pf_input_event(engine, 0, 10, first, 99, 1, 0) < 0, "stale event rejected");
  require(level(engine, 258) == 1, "stale release leaves held image unchanged");
  event(engine, 0, 10, 101, 1, 1);
  event(engine, 0, 10, 102, 1, 0);
  require(level(engine, 258) == 0, "repeat does not require a second release");
  require(pf_input_attach(engine, 0, 11, first, PF_INPUT_PHYSICAL, 1, 1) < 0, "contradictory masks rejected");
  require(pf_input_attach(engine, 0, 11, first, PF_INPUT_PHYSICAL, 64, 0) < 0, "axis mask rejected");
  require(info(engine)[PF_INPUT_RECORDS + PF_INPUT_SESSION] == 10, "failed attach preserves lease");
  event(engine, 0, 10, 103, 5, 1);
  require(pf_input_is_panic(engine, 0, 10, first, 104, 5, 1) == 0, "initial unknown held does not become Panic");
  event(engine, 0, 10, 104, 5, 0);
  require(pf_input_is_panic(engine, 0, 10, first, 105, 5, 1) == 1, "fresh bound Panic classified");
  require(pf_input_is_panic(engine, 0, 10, first - 1, 105, 5, 1) == 0, "stale binding cannot gain priority");
  ok(engine, pf_input_revoke(engine, 0, 10));
  auto revoked = info(engine);
  require(revoked[PF_INPUT_COUNT] == 0 && revoked[PF_INPUT_SESSION_HIGH_WATERMARK] == 10 &&
              revoked[PF_INPUT_PANIC_MASK] == 32,
          "revocation retains allocator state and bindings");
  require(std::all_of(revoked.begin() + PF_INPUT_RECORDS, revoked.end(), [](double value) { return value == 0; }),
          "unused readback zero");
  for (int slot = 0; slot < PF_INPUT_PRODUCERS; ++slot) attach(engine, slot, 100 + slot, PF_INPUT_KEYBOARD, 223);
  require(info(engine)[PF_INPUT_COUNT] == PF_INPUT_PRODUCERS, "bounded producer table full");
  require(pf_input_attach(engine, PF_INPUT_PRODUCERS, 999, first, PF_INPUT_POINTER, 223, 0) < 0,
          "out of bounds producer rejected");
  start(engine);
  pf_stop(engine);
  require(generation(engine) == first && info(engine)[PF_INPUT_COUNT] == PF_INPUT_PRODUCERS,
          "Stop and Start retain bindings and producer leases");
  auto malformed = empty_program({0, PF_INPUT_CUES, 1, 1, PF_INPUT_CUES, 1});
  require(pf_configure_compiled(engine, malformed.data(), uint32_t(malformed.size())) < 0,
          "overlapping bindings rejected");
  for (auto invalid : {empty_program({0, PF_INPUT_CUES, 0}), empty_program({0, PF_INPUT_PANIC, 1}),
                       empty_program({0, PF_INPUT_CUES, 1, 0, PF_INPUT_TEMPO, 0})})
    require(pf_configure_compiled(engine, invalid.data(), uint32_t(invalid.size())) < 0,
            "invalid physical binding table rejected");
  auto old_packet = empty_program();
  old_packet[1] = PF_COMPILED_LEGACY_VERSION;
  require(pf_configure_compiled(engine, old_packet.data(), uint32_t(old_packet.size())) < 0,
          "packet six cannot acquire new binding semantics");
  require(generation(engine) == first && info(engine)[PF_INPUT_COUNT] == PF_INPUT_PRODUCERS,
          "failed load preserves producer table");
  load(engine, empty_program());
  require(generation(engine) == first + 1 && info(engine)[PF_INPUT_COUNT] == 0,
          "successful song replacement invalidates leases");
  require(pf_input_event(engine, 0, 100, first, 200, 0, 1) < 0, "old generation cannot cross song replacement");
  attach(engine, 0, 132, PF_INPUT_PHYSICAL, 1);
  event(engine, 0, 132, 5, 0, 1);
  Engine same_bindings;
  load(same_bindings, empty_program());
  const auto held = info(engine);
  ok(same_bindings, pf_input_inherit(same_bindings, engine));
  require(info(same_bindings) == held && level(same_bindings, 257) == 1, "same bindings retain held readback and the source sequence");
  require(pf_input_event(same_bindings, 0, 132, generation(same_bindings), 5, 0, 0) < 0,
          "replayed sequence cannot release the retained button");
  event(same_bindings, 0, 132, 6, 0, 0);
  require(level(same_bindings, 257) == 0, "the original producer can release after replacement");
  require(pf_input_inherit(same_bindings, engine) < 0, "active candidate cannot overwrite leases");

  Engine changed_bindings;
  load(changed_bindings, empty_program({0, PF_INPUT_PANIC, 0}));
  ok(changed_bindings, pf_input_inherit(changed_bindings, same_bindings));
  const auto changed = info(changed_bindings);
  require(changed[PF_INPUT_GENERATION] == held[PF_INPUT_GENERATION] + 1 && changed[PF_INPUT_COUNT] == 0 &&
              changed[PF_INPUT_SESSION_HIGH_WATERMARK] == 132,
          "changed bindings retire the old generation and keep the allocator watermark");
  require(pf_input_attach(changed_bindings, 0, 132, generation(changed_bindings), PF_INPUT_POINTER, 223, 0) < 0,
          "inherited session cannot be reused");
  Engine exhausted, candidate;
  ok(exhausted, pf_input_attach(exhausted, 0, 9007199254740991., generation(exhausted), PF_INPUT_POINTER, 223, 0));
  const auto before = info(candidate);
  require(pf_input_inherit(candidate, exhausted) < 0 && info(candidate) == before,
          "exhausted watermark fails before candidate mutation");
}
void ownership_checks(bool grouped_failure) {
  Engine engine;
  load(engine, held_program(grouped_failure));
  prepare_first_take(engine);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 3);
  attach(engine, 1, 2, PF_INPUT_POINTER, 223);
  event(engine, 0, 1, 1, 0, 1);
  require(playing(engine, 0), "physical held selection admitted");
  require(pf_input_event(engine, 1, 2, generation(engine), 1, 1, 1) < 0, "unready other-row selection rejected");
  require(playing(engine, 0), "rejected admission preserves another producer's held sample");
  event(engine, 1, 2, 2, 1, 0);
  ok(engine, pf_input_revoke(engine, 1, 2));
  require(playing(engine, 0), "failed producer release and revoke cannot steal held ownership");
  ok(engine, pf_control(engine, 7, 0, nullptr, 0));
  ok(engine, pf_control(engine, 8, 0, nullptr, 0));
  require(playing(engine, 0), "legacy releases cannot release physical owner");
  event(engine, 0, 1, 2, 0, 0);
  require(!playing(engine, 0), "matching physical release stops its held sample");
}
void all_row_binding(std::vector<double>& data) {
  data.resize(data.size() - 8);
  const double binding[]{PF_INPUT_MAGIC, 1, 0, PF_INPUT_CUES, 3};
  data.insert(data.end(), std::begin(binding), std::end(binding));
}
void partial_batch_checks() {
  Engine engine;
  auto data = held_program(true);
  all_row_binding(data);
  load(engine, data);
  prepare_first_take(engine);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 1);
  attach(engine, 1, 2, PF_INPUT_POINTER, 223);
  require(pf_input_event(engine, 0, 1, generation(engine), 1, 0, 1) < 0, "partial batch reports failed row");
  require(playing(engine, 0), "partial batch still admits successful held row");
  event(engine, 1, 2, 1, 0, 1);
  event(engine, 1, 2, 2, 0, 0);
  require(playing(engine, 0), "already-used cue cannot acquire another producer's ownership");
  event(engine, 0, 1, 2, 0, 0);
  require(!playing(engine, 0), "partial batch's successful held owner can release");
}
void superseded_owner_checks() {
  Engine engine;
  auto data = held_program(false);
  data[PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + 2 * PF_COMPILED_CUE_FIELDS + 12] = PF_GATED_MODE;
  load(engine, data);
  prepare_first_take(engine);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 1);
  attach(engine, 1, 2, PF_INPUT_POINTER, 223);
  event(engine, 0, 1, 1, 0, 1);
  until(engine, 4);
  event(engine, 1, 2, 1, 0, 1);
  require(playing(engine, 0), "later gated press admits a fresh owner");
  ok(engine, pf_input_revoke(engine, 0, 1));
  require(playing(engine, 0), "old owner revocation cannot stop superseding owner");
  attach(engine, 0, 3, PF_INPUT_PHYSICAL, 1);
  require(pf_input_event(engine, 0, 1, generation(engine), 200, 0, 0) < 0,
          "old session release rejected after replacement");
  require(playing(engine, 0), "old session release leaves current held sample");
  event(engine, 1, 2, 2, 0, 0);
  require(!playing(engine, 0), "superseding owner can release its sample");
}
void superseded_pending_checks(bool revoke_before_boundary) {
  Engine engine;
  auto data = held_program(false);
  data[PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + 2 * PF_COMPILED_CUE_FIELDS + 12] = PF_GATED_MODE;
  const double pending[]{0, 0, 4, 0, PF_PLAY, 1, 0, -1, -1, 0, 0, PF_AUTOPLAY, PF_HELD_MODE, 0, -1, 0};
  data.insert(data.begin() + PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + 6 * PF_COMPILED_CUE_FIELDS,
              std::begin(pending), std::end(pending));
  data[9] = 7;
  load(engine, data);
  prepare_first_take(engine);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 1);
  attach(engine, 1, 2, PF_INPUT_POINTER, 223);
  event(engine, 0, 1, 1, 0, 1);
  event(engine, 0, 1, 2, 0, 0);
  until(engine, 4);
  event(engine, 0, 1, 3, 0, 1);
  until(engine, 4, 2);
  event(engine, 1, 2, 1, 0, 1);
  require(playing(engine, 0), "current gated owner admitted over another source's pending held launch");
  if (revoke_before_boundary) {
    ok(engine, pf_input_revoke(engine, 0, 1));
    require(playing(engine, 0), "revoking superseded pending owner preserves current gated playback");
  }
  until(engine, 5);
  event(engine, 1, 2, 2, 0, 0);
  event(engine, 1, 2, 3, 0, 1);
  require(playing(engine, 0), "superseded pending launch cannot replace the current gated instrument");
}
void staged_owner_invalidation_checks(int mode, bool revoke) {
  Engine engine;
  auto data = held_program(false);
  const double added[]{
    0, 0, 4, -1, PF_PLAY, 1, 0, -1, -1, 0, 0, PF_AUTOPLAY, PF_HELD_MODE, 0, -1, 0,
    1, 1, 4, -1, PF_PLAY, 1, 0, -1, -1, 1, 0, PF_AUTOPLAY, double(mode), 0, -1, 0
  };
  data.insert(data.begin() + PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + 6 * PF_COMPILED_CUE_FIELDS,
              std::begin(added), std::end(added));
  data[9] = 8;
  load(engine, data);
  start(engine);
  ok(engine, pf_control(engine, 0, 0, nullptr, 0));
  until(engine, 1);
  ok(engine, pf_control(engine, 0, 0, nullptr, 0));
  ok(engine, pf_control(engine, 1, 0, nullptr, 0));
  until(engine, 2);
  ok(engine, pf_control(engine, 1, 0, nullptr, 0));
  until(engine, 3);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 3);
  attach(engine, 1, 2, PF_INPUT_POINTER, 223);
  event(engine, 0, 1, 1, 1, 1);
  require(playing(engine, 1), "earlier Yellow held playback admitted");
  until(engine, 4);
  event(engine, 0, 1, 2, 0, 1);
  event(engine, 1, 2, 1, 1, 1);
  until(engine, 5);
  if (revoke) {
    ok(engine, pf_input_revoke(engine, 1, 2));
    ok(engine, pf_input_revoke(engine, 0, 1));
  } else {
    event(engine, 1, 2, 2, 1, 0);
    event(engine, 0, 1, 3, 1, 0);
    event(engine, 0, 1, 4, 0, 0);
  }
  require(!playing(engine, 0) && !playing(engine, 1), "staged launches cannot survive every admitted owner's release");
}
void ordered_batch_checks() {
  Engine engine;
  auto data = held_program(false);
  all_row_binding(data);
  data[12] = 1;
  data[13] = 0;
  for (int cue = 0; cue < data[9]; ++cue) {
    const auto offset = PF_COMPILED_HEADER_FIELDS + 2 * PF_COMPILED_TAKE_FIELDS + cue * PF_COMPILED_CUE_FIELDS;
    data[offset] = 1 - data[offset];
  }
  load(engine, data);
  start(engine);
  attach(engine, 0, 1, PF_INPUT_PHYSICAL, 1);
  event(engine, 0, 1, 1, 0, 1);
  event(engine, 0, 1, 2, 0, 0);
  until(engine, 1);
  std::array<double, PF_EVENT_FIELDS * PF_EVENT_CAPACITY> events{};
  pf_drain_events(engine, events.data(), PF_EVENT_CAPACITY);
  event(engine, 0, 1, 3, 0, 1);
  const auto count = pf_drain_events(engine, events.data(), PF_EVENT_CAPACITY);
  std::vector<int> cues;
  for (uint32_t index = 0; index < count; ++index) {
    const auto* row = events.data() + index * PF_EVENT_FIELDS;
    if (row[PF_EVENT_TYPE] == PF_CONTROL && row[PF_EVENT_CUE] >= 0) cues.push_back(int(row[PF_EVENT_CUE]));
  }
  require(cues == std::vector<int>({1, 4}), "one selected-row batch commits before incoming lower row arm");
  event(engine, 0, 1, 4, 0, 0);
  until(engine, 2);
  double first[PF_TAKE_FIELDS], second[PF_TAKE_FIELDS];
  pf_compiled_take_info(engine, 0, first);
  pf_compiled_take_info(engine, 1, second);
  require(first[PF_TAKE_READY] == 1 && second[PF_TAKE_READY] == 0, "commit and incoming capture share boundary");
  until(engine, 3);
  pf_compiled_take_info(engine, 1, second);
  require(second[PF_TAKE_READY] == 1, "missed commit still completes incoming capture");
  require(!playing(engine, 0) && !playing(engine, 1), "missed play remains manual");
}
std::vector<double> vocal_preflight_program() {
  return {
    PF_COMPILED_MAGIC, PF_COMPILED_VERSION, 4, 6, 120, 6, 25, 25, 2, 4, 2, 0, 0, 1, 2, 3,
    2, 0, 3.5, 3, 0, 1, 3, 0, 0,
    3, 0, 3.25, 3, 0, 1, 3, 0, 1,
    2, 2, 0, -1, PF_ARM, 2, 3.5, 0, -1, -1, 0, PF_AUTOPLAY, PF_ONESHOT_MODE, 0, -1, 0,
    3, 3, 0, -1, PF_ARM, 2, 3.25, 1, -1, -1, 0, PF_AUTOPLAY, PF_ONESHOT_MODE, 0, -1, 0,
    2, 2, 3, -1, PF_COMMIT, 2, 0, -1, 0, 0, 0, PF_STORE_ONLY, PF_ONESHOT_MODE, 0, -1, 0,
    3, 3, 3, -1, PF_COMMIT, 2, 0, -1, 1, 1, 0, PF_STORE_ONLY, PF_ONESHOT_MODE, 0, -1, 0,
    0, 0, 1, 1, 1, 1,
    PF_COMPILED_PREFLIGHT_MAGIC, 2, 64, 0, 1,
  };
}
bool render_preflight(pf_engine* engine) {
  std::array<float, 128> input{}, left{}, right{};
  input.fill(.25f);
  uint32_t offset = 0, song_frames = 0;
  ok(engine, pf_process_stems_with_song_span(engine, input.data(), left.data(), right.data(), nullptr, nullptr, nullptr, 128, &offset, &song_frames));
  require(song_frames == 0, "preflight PCM is not published as song audio");
  return std::any_of(left.begin(), left.end(), [](float value) { return std::abs(value) > .001f; });
}
bool advance_preflight_to(pf_engine* engine, int stage) {
  bool heard = false;
  for (int attempt = 0; attempt < 600 && pf_preflight_stage(engine) != stage; ++attempt)
    heard = render_preflight(engine) || heard;
  require(pf_preflight_stage(engine) == stage, "expected preflight stage reached");
  double snapshot[PF_FIELDS]; pf_snapshot(engine, snapshot);
  require(snapshot[PF_PREFLIGHT_STAGE] == stage, "preflight stage available in snapshots");
  return heard;
}
void vocal_preflight_checks() {
  Engine engine;
  const auto program = vocal_preflight_program();
  auto duplicate = program; duplicate.back() = 0;
  require(pf_configure_compiled(engine, duplicate.data(), uint32_t(duplicate.size())) < 0, "duplicate setup take rejected");
  load(engine, program);
  require(pf_start(engine, 120, 1, 4, 5, 0, 0) < 0, "preflight needs a microphone");
  ok(engine, pf_set_microphone(engine, 1));
  attach(engine, 0, 17, PF_INPUT_PHYSICAL, 1u << 5);
  attach(engine, 1, 18, PF_INPUT_POINTER, 1u << 4);
  ok(engine, pf_start(engine, 120, 1, 4, 5, 0, 0));
  require(pf_preflight_stage(engine) == 1 && pf_audio_needed(engine) == 1, "Start waits with audio running for reference press");
  require(pf_input_is_panic(engine, 0, 17, generation(engine), 1, 5, 1) == 0, "waiting mushroom is a setup advance");
  event(engine, 0, 17, 1, 5, 1);
  require(pf_preflight_stage(engine) == 2, "mushroom starts one reference");
  double tuning[PF_TUNER_FIELDS]; pf_tuner_info(engine, tuning);
  require(tuning[PF_TUNER_ROOT] == 64 && tuning[PF_TUNER_PREVIEW_KIND] == 1, "E4 plays as a single reference");
  require(advance_preflight_to(engine, 3), "the reference is audible");
  event(engine, 0, 17, 2, 5, 1);
  require(pf_preflight_stage(engine) == 3, "held mushroom cannot advance twice");
  event(engine, 0, 17, 3, 5, 0);
  event(engine, 0, 17, 4, 5, 1);
  require(pf_preflight_stage(engine) == 4, "next press begins take 1 count-in");
  require(advance_preflight_to(engine, 5), "take 1 has audible count-in");
  require(take_ready(engine, 0) && !take_ready(engine, 1), "only the first take commits");
  double take[PF_TAKE_FIELDS]; pf_compiled_take_info(engine, 0, take);
  require(take[PF_TAKE_LENGTH] == 34000, "4& pickup and two full bars are captured");
  require(pf_input_is_panic(engine, 1, 18, generation(engine), 1, 4, 1) == 0, "virtual mushroom can advance too");
  event(engine, 1, 18, 1, 4, 1);
  require(pf_preflight_stage(engine) == 6, "next press begins take 2 count-in");
  until(engine, 1);
  event(engine, 0, 17, 5, 5, 0);
  require(pf_input_is_panic(engine, 0, 17, generation(engine), 6, 5, 1) == 1, "mushroom is Panic during recording");
  event(engine, 0, 17, 6, 5, 1);
  require(!pf_preflight_stage(engine) && take_ready(engine, 0) && !take_ready(engine, 1), "Panic discards only the active draft");
  event(engine, 1, 18, 2, 4, 0);
  ok(engine, pf_start(engine, 120, 1, 4, 5, 0, 0));
  event(engine, 1, 18, 3, 4, 1);
  advance_preflight_to(engine, 5);
  event(engine, 1, 18, 4, 4, 0);
  event(engine, 1, 18, 5, 4, 1);
  advance_preflight_to(engine, PF_PREFLIGHT_AWAITING_START);
  pf_compiled_take_info(engine, 1, take);
  require(take[PF_TAKE_READY] == 1 && take[PF_TAKE_LENGTH] == 35000, "4e pickup and two full bars are captured");
  for (int block = 0; block < 160; ++block)
    require(!render_preflight(engine), "completed setup waits silently beyond the count-in");
  event(engine, 1, 18, 6, 4, 1);
  require(pf_preflight_stage(engine) == PF_PREFLIGHT_AWAITING_START, "the held mushroom cannot launch after recording");
  event(engine, 0, 17, 7, 5, 0);
  require(pf_input_is_panic(engine, 0, 17, generation(engine), 8, 5, 1) == 0, "final mushroom press advances setup");
  event(engine, 0, 17, 8, 5, 1);
  double started[PF_FIELDS]; pf_snapshot(engine, started);
  require(!pf_preflight_stage(engine) && started[PF_PHASE] == PF_COUNT_IN && started[PF_START_BAR] == 4,
    "fresh physical mushroom press starts the requested song count-in");
  until(engine, 4);
  pf_stop(engine);
  ok(engine, pf_start(engine, 120, 1, 1, 6, 0, 0));
  require(!pf_preflight_stage(engine) && take_ready(engine, 0) && take_ready(engine, 1), "restart at bar 1 retains the preparation takes");
  until(engine, 4);
  require(take_ready(engine, 0) && take_ready(engine, 1), "synthetic preparation cues are inactive in chart playback");
}
}  // namespace
int main() {
  vocal_preflight_checks();
  pedal_bar_jump_cues_an_immediate_downbeat();
  pedal_pads_shift_counts_in_both_meters();
  bar_jump_preserves_an_unfinished_capture();
  dedicated_pedal_checks();
  pedal_tempo_waits_for_the_next_downbeat(0, false);
  pedal_tempo_waits_for_the_next_downbeat(1, false);
  pedal_tempo_waits_for_the_next_downbeat(2, false);
  pedal_tempo_waits_for_the_next_downbeat(1, true);
  six_eighth_note_pedal_taps_keep_the_written_bar();
  six_eighth_tempo_applies_on_the_next_pulse(0, false, false);
  six_eighth_tempo_applies_on_the_next_pulse(0, true, false);
  six_eighth_tempo_applies_on_the_next_pulse(0, true, true);
  six_eighth_tempo_applies_on_the_next_pulse(1, false, false);
  six_eighth_tempo_applies_on_the_next_pulse(1, true, false);
  mushroom_capture_checks(true, false);
  mushroom_capture_checks(false, false);
  mushroom_capture_checks(false, true);
  unbound_light_checks();
  sequenced_baseline_while_held();
  exhaustive_held_image_checks();
  identified_input_events();
  announced_cue_events();
  protocol_checks();
  ownership_checks(false);
  ownership_checks(true);
  partial_batch_checks();
  superseded_owner_checks();
  superseded_pending_checks(false);
  superseded_pending_checks(true);
  staged_owner_invalidation_checks(PF_HELD_MODE, false);
  staged_owner_invalidation_checks(PF_HELD_MODE, true);
  staged_owner_invalidation_checks(PF_GATED_MODE, false);
  staged_owner_invalidation_checks(PF_GATED_MODE, true);
  ordered_batch_checks();
  std::cout << "Physical input checks passed.\n";
}
