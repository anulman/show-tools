#include "audio_pump.h"
#include "instrument.h"
#include "alsa_run.h"
#include <cerrno>
#include <algorithm>
#include <array>
#include <cstdlib>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

using native_host::AudioPump;
namespace {
void require_at(bool condition, const char* expected, int line) {
  if (condition) return;
  std::fprintf(stderr, "audio_pump_tests.cpp:%d: %s\n", line, expected);
  std::abort();
}
#define require(condition) require_at((condition), #condition, __LINE__)
struct Sink { std::vector<float> samples; uint32_t limit; };
int64_t write_short(void* context, const float* data, uint32_t frames) {
  auto& sink = *static_cast<Sink*>(context);
  frames = std::min(frames, sink.limit);
  sink.samples.insert(sink.samples.end(), data, data + 2 * frames);
  return frames;
}
std::vector<uint8_t> compiled_packet() {
  const std::vector<double> table{PF_COMPILED_MAGIC, PF_COMPILED_LEGACY_VERSION, 4, 4, 120, 4, 25, 25, 3, 7, 4, 0, 0, 1, 2, 3,
      0,1,0,2,0,1,2,0,0, 0,2,0,3,0,1,3,0,0, 1,3,0,4,0,1,4,0,2,
      0,0,0,-1,PF_ARM,1,0,0,-1,-1,0, 0,0,1,-1,PF_COMMIT_ARM,1,0,1,0,0,0,
      0,0,2,-1,PF_COMMIT,1,0,-1,1,1,0, 1,1,2,-1,PF_ARM,1,0,2,-1,-1,0,
      0,0,3,3,PF_STOP,2,3.25,-1,-1,-1,0, 1,1,3,-1,PF_COMMIT,1,0,-1,2,2,0,
      0,0,4,-1,PF_PLAY,0,0,-1,-1,0,0, 0,0,1,1,0,1,1,1,1,2,2,1};
  std::vector<uint8_t> bytes(table.size() * 8);
  for (size_t i = 0; i < table.size(); ++i) {
    uint64_t bits; std::memcpy(&bits, &table[i], sizeof(bits));
    for (unsigned j = 0; j < 8; ++j) bytes[i * 8 + j] = uint8_t(bits >> (j * 8));
  }
  return bytes;
}
struct StatefulDevice {
  enum class State { Setup, Prepared, Running };
  State capture = State::Setup, playback = State::Setup;
  int prepares = 0, drops = 0, drains = 0;
  bool draining = false, hold_drain = false;
  uint32_t written = 0;
  int prepare() {
    ++prepares;
    if (capture == State::Running || playback == State::Running) return -EBUSY;
    capture = playback = State::Prepared;
    return 0;
  }
  void read() { capture = State::Running; }
  static int64_t write(void* context, const float*, uint32_t frames) {
    auto& device = *static_cast<StatefulDevice*>(context);
    device.playback = State::Running;
    frames = std::min(frames, 17u);
    device.written += frames;
    return frames;
  }
  int finish() {
    if (!draining) {
      require(capture == State::Running && playback == State::Running);
      capture = State::Setup;
      draining = true;
      ++drains;
    }
    if (hold_drain) return 1;
    playback = State::Setup;
    draining = false;
    return 0;
  }
  int drop() { capture = playback = State::Setup; draining = false; ++drops; return 0; }
};
void verify_click_routing(bool song_click) {
  native_host::Instrument instrument({8000, 32, 30, 509, true});
  const auto packet = compiled_packet();
  native_host::Profiles dry{};
  dry.revisions.fill(1);
  require(instrument.prepare(packet.data(), packet.size(), dry));
  if (!song_click) require(instrument.set_click(0) == 0);
  require(instrument.start({120, 1, 1, 1, 0, 0}));
  std::array<float, 509> input{};
  input.fill(.25f);
  Sink speakers{{}, 17};
  uint32_t recorded = 0;
  constexpr uint32_t beat_frames = 4000;
  constexpr uint32_t run_frames = 9 * beat_frames;
  for (uint32_t offset = 0; offset < run_frames; offset += input.size()) {
    const uint32_t frames = std::min<uint32_t>(input.size(), run_frames - offset);
    require(instrument.render(input.data(), frames) == 0);
    const auto* mix = instrument.mix();
    require(std::all_of(mix->song_mix(), mix->song_mix() + mix->song_frames() * 2,
      [](float sample) { return sample == .25f; }));
    recorded += mix->song_frames();
    while (instrument.pending()) require(instrument.write(write_short, &speakers) > 0);
  }
  require(recorded == 4 * beat_frames);
  require(speakers.samples.size() == 2 * run_frames);
  for (uint32_t beat = 0; beat < 9; ++beat) {
    const float music = .25f;
    bool heard_click = false;
    for (uint32_t i = beat * beat_frames; i < (beat + 1) * beat_frames; ++i) {
      require(speakers.samples[i * 2] == music);
      heard_click |= std::abs(speakers.samples[i * 2 + 1]) > .01f;
      if (i % beat_frames > 2000) require(speakers.samples[i * 2 + 1] == 0.f);
    }
    require(heard_click == (beat > 0 && (beat < 5 || song_click)));
  }
}
void verify_idle_monitor() {
  native_host::Instrument instrument({8000, 32, 30, 509, true, true});
  native_host::AlsaRun run;
  StatefulDevice device;
  const auto packet = compiled_packet();
  const pf_effect_definition slapback{PF_EFFECT_SLAPBACK, 1, {{40, 0, .5}}};
  native_host::Profiles processed{{}, {}, &slapback, 1};
  processed.revisions.fill(1);
  processed.counts[PF_DEFAULT_PROFILE] = 1;
  require(!instrument.audio_needed());
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), processed));
  require(instrument.idle_monitor_only() && instrument.audio_needed());
  require(run.utility(instrument, device) == 0 && run.active() && device.prepares == 1);

  std::array<float, 509> input{};
  input[0] = .5f;
  std::array<double, PF_FIELDS> before{}, after{};
  pf_snapshot(instrument.engine(), before.data());
  device.read();
  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  Sink preflight{{}, 17};
  while (instrument.pending()) require(instrument.write(write_short, &preflight) > 0);
  require(preflight.samples.size() == 2 * input.size());
  require(preflight.samples[0] == .5f && preflight.samples[1] == 0.f);
  require(preflight.samples[640] == .25f && preflight.samples[641] == 0.f);
  pf_snapshot(instrument.engine(), after.data());
  require(before == after && after[PF_PHASE] == PF_IDLE);
  require(run.complete(instrument, device) == 0 && device.drains == 0);

  require(instrument.audition(PF_BACKUP_PROFILE) == 0);
  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  Sink auditioned{{}, 17};
  while (instrument.pending()) require(instrument.write(write_short, &auditioned) > 0);
  require(auditioned.samples[0] == .5f && auditioned.samples[1] == 0.f);
  require(auditioned.samples[640] == 0 && auditioned.samples[641] == 0);
  pf_snapshot(instrument.engine(), after.data());
  require(before == after && instrument.audition_profile() == PF_BACKUP_PROFILE);
  require(instrument.audition(-1) == 0 && instrument.audition_profile() == -1);


  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  require(instrument.write(write_short, &preflight) == 17);
  const auto old_engine = instrument.engine();
  const auto old_pending = instrument.pending();
  const native_host::Start invalid{39, 0, 1, 1, 0, 0};
  require(run.start(instrument, device, invalid) == -1 && device.drops == 0 && device.prepares == 1);
  require(instrument.pending() == old_pending && instrument.engine() == old_engine);
  std::array<uint8_t, 8> invalid_packet{};
  auto dry = processed;
  dry.counts[PF_DEFAULT_PROFILE] = 0; dry.effects = nullptr; dry.effect_count = 0;
  require(!instrument.prepare(invalid_packet.data(), invalid_packet.size(), dry));
  require(instrument.pending() == old_pending && instrument.engine() == old_engine);
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), dry));
  require(instrument.pending() == 0 && instrument.engine() != old_engine);
  require(run.utility(instrument, device) == 0 && device.prepares == 1 && device.drops == 0);

  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  Sink switched{{}, 17};
  while (instrument.pending()) require(instrument.write(write_short, &switched) > 0);
  require(switched.samples[0] == .5f && switched.samples[1] == 0.f);
  require(switched.samples[640] == 0 && switched.samples[641] == 0);

  const native_host::Start start{120, 1, 1, 1, 0, 0};
  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  require(instrument.audition(PF_BACKUP_PROFILE) == 0);
  require(run.start(instrument, device, start) == 0 && device.prepares == 1 && device.drops == 0);
  require(instrument.audition_profile() == -1 && instrument.audition(PF_BACKUP_PROFILE) < 0);
  require(instrument.lifecycle() == native_host::Lifecycle::Running && !instrument.idle_monitor_only());
  while (instrument.pending()) require(instrument.write(StatefulDevice::write, &device) > 0);
  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  pf_snapshot(instrument.engine(), after.data());
  require(after[PF_PHASE] == PF_COUNT_IN && after[PF_FRAME] > before[PF_FRAME]);

  instrument.stop();
  require(run.drop(device) == 0 && run.utility(instrument, device) == 0);
  require(run.active() && device.prepares == 2 && device.drops == 1 && instrument.idle_monitor_only());
  require(instrument.render(input.data(), uint32_t(input.size())) == 0);
  require(instrument.control(4, 0) == 0 && !instrument.audio_needed() && instrument.pending() == 0);
  require(run.drop(device) == 0 && !run.active());
  instrument.stop();
  require(!instrument.audio_needed());
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), dry) && !instrument.audio_needed());
  require(run.start(instrument, device, start) == 0);
  instrument.stop();
  require(instrument.audio_needed() && instrument.idle_monitor_only());
}

void verify_tambourine_audition() {
  native_host::Instrument instrument({48000, 32, 30, 128, true, true});
  native_host::AlsaRun run;
  StatefulDevice device;
  const auto packet = compiled_packet();
  native_host::Profiles dry{}; dry.revisions.fill(1);
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), dry));
  require(instrument.idle_monitor_only() && run.utility(instrument, device) == 0);
  require(instrument.audition_tambourine(127) < 0);
  require(instrument.audition_tambourine(0) == 0 && instrument.audition_tambourine(127) == 0);
  require(!instrument.has_tambourine_output() && !instrument.idle_monitor_only());

  std::array<float, 128> input{}; input.fill(.25f);
  require(instrument.render(input.data(), input.size()) == 0 && instrument.mix()->song_frames() == 0);
  require(instrument.has_tambourine_output());
  Sink mix{{}, 17};
  while (instrument.pending()) require(instrument.write(write_short, &mix) > 0);
  require(mix.samples.size() == input.size() * 2 && mix.samples[0] != .25f);
  for (size_t frame = 0; frame < input.size(); ++frame) require(mix.samples[frame * 2 + 1] == 0.f);

  require(instrument.render(input.data(), input.size()) == 0 && instrument.pending() == input.size());
  device.read();
  require(instrument.write(StatefulDevice::write, &device) == 17 && instrument.pending() == input.size() - 17);
  require(run.start(instrument, device, {120, 0, 1, 4, 0, 0}) == 0);
  require(instrument.pending() == 0 && device.drops == 1 && device.prepares == 2);
  require(!instrument.has_tambourine_output() && instrument.audition_tambourine(127) < 0);
  require(instrument.audition_tambourine(0) == 0 && instrument.audition_tambourine(127) == 0);
  require(instrument.render(input.data(), input.size()) == 0 && instrument.mix()->song_frames() == input.size());
  require(!instrument.has_tambourine_output() && instrument.pending() == input.size());
  require(instrument.audition_tambourine(-1) == 0 && instrument.pending() == input.size());
  require(run.active() && device.drops == 1 && device.prepares == 2);
  instrument.stop();

  require(instrument.audition_tambourine(0) == 0 && instrument.audition_tambourine(127) == 0);
  require(instrument.render(input.data(), input.size()) == 0 && instrument.pending() == input.size());
  require(instrument.audition_tambourine(-1) == 0 && instrument.pending() == 0);
  require(!instrument.has_tambourine_output() && instrument.audition_tambourine(127) < 0);
  require(instrument.render(input.data(), input.size()) == 0);
  mix.samples.clear();
  while (instrument.pending()) require(instrument.write(write_short, &mix) > 0);
  for (size_t i = 0; i < mix.samples.size(); i += 2) {
    require(mix.samples[i] == .25f);
    require(mix.samples[i + 1] == 0.f);
  }

  require(instrument.audition_tambourine(0) == 0 && instrument.audition_tambourine(127) == 0);
  require(instrument.render(input.data(), input.size()) == 0);
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), dry));
  require(instrument.pending() == 0 && instrument.audition_tambourine(127) < 0);

  require(instrument.audition_tambourine(0) == 0 && instrument.audition_tambourine(127) == 0);
  mix.samples.clear();
  for (unsigned block = 0; block < 91; ++block) {
    require(instrument.render(input.data(), input.size()) == 0);
    while (instrument.pending()) require(instrument.write(write_short, &mix) > 0);
  }
  require(instrument.idle_monitor_only() && !instrument.has_tambourine_output());
  require(instrument.render(input.data(), input.size()) == 0);
  require(instrument.audition_tambourine(-1) == 0 && instrument.pending() == input.size());
}

void verify_tambourine_retrigger_during_drain() {
  native_host::Instrument instrument({48000, 32, 30, 256, false});
  native_host::AlsaRun run;
  StatefulDevice device;
  const auto packet = compiled_packet();
  native_host::Profiles dry{}; dry.revisions.fill(1);
  require(instrument.prepare(packet.data(), packet.size(), dry));
  require(instrument.audition_tambourine(0) == 0 && !instrument.audio_needed());
  require(run.utility(instrument, device) == 0 && !run.active() && device.prepares == 0);

  require(instrument.audition_tambourine(127) == 0 && instrument.audio_needed());
  require(run.utility(instrument, device) == 0 && run.active() && device.prepares == 1);
  while (instrument.audio_needed()) {
    device.read();
    require(instrument.render(nullptr, 256) == 0);
    while (instrument.pending()) require(instrument.write(StatefulDevice::write, &device) > 0);
  }
  device.hold_drain = true;
  require(run.complete(instrument, device) == 0 && !run.can_activate() && device.drains == 1);
  require(instrument.audition_tambourine(127) == 0 && instrument.audio_needed());
  require(run.complete(instrument, device) == 0 && !run.can_activate() && device.prepares == 1);
  device.hold_drain = false;
  require(run.complete(instrument, device) == 0 && run.can_activate() && run.active());
  require(device.prepares == 2 && device.drops == 0);
  require(instrument.render(nullptr, 256) == 0);
  Sink retrigger{{}, 256};
  require(instrument.write(write_short, &retrigger) == 256);
  require(retrigger.samples[0] != 0 && retrigger.samples[1] == 0.f);
}

void verify_start_during_tuning_utility_drain() {
  constexpr double rate = 8000;
  native_host::Instrument instrument({rate, 32, 30, 128, true});
  native_host::AlsaRun run;
  StatefulDevice device;
  const auto packet = compiled_packet();
  native_host::Profiles dry{}; dry.revisions.fill(1);
  require(instrument.prepare(packet.data(), packet.size(), dry));
  std::array<double, PF_TUNER_FIELDS> tuner{};
  const std::array<double, 8> slots{0, 1, 2, 3, 4, 5, 6, 7};
  pf_tuner_info(instrument.engine(), tuner.data());
  require(instrument.begin_required_tuning(uint32_t(tuner[PF_TUNER_REVISION]), 0, slots.data(), slots.size(), 52, 0) == 0);
  require(run.utility(instrument, device) == 0 && run.active());
  std::array<double, PF_INPUT_INFO_FIELDS> routing{};
  pf_input_info(instrument.engine(), routing.data());
  const double generation = routing[PF_INPUT_GENERATION];
  require(instrument.input_attach(0, 1, generation, PF_INPUT_PHYSICAL, 63, 0) == 0);
  constexpr uint32_t musical_knob = 6;
  double sequence = 0;

  std::array<float, 128> input{};
  std::array<double, 32> bank{};
  uint32_t frame = 0;
  for (int midi : {52, 54, 56, 57, 59, 61, 63, 64}) {
    const double phase_step = 2 * std::acos(-1.) * 440 * std::pow(2., (midi - 69) / 12.) / rate;
    for (int block = 0; block < 200; ++block) {
      for (auto& sample : input) sample = float(.2 * std::sin(phase_step * frame++));
      device.read();
      require(instrument.render(input.data(), input.size()) == 0);
      while (instrument.pending()) require(instrument.write(StatefulDevice::write, &device) > 0);
    }
    pf_tuning_bank_info(instrument.engine(), bank.data());
    require(bank[5]);
    require(instrument.input_event(0, 1, generation, ++sequence, musical_knob, 4) == 0);
    require(instrument.input_event(0, 1, generation, ++sequence, musical_knob, -2) == 0);
  }
  pf_tuner_info(instrument.engine(), tuner.data());
  require(tuner[PF_TUNER_COMPLETE] && !instrument.audio_needed());

  device.hold_drain = true;
  require(run.complete(instrument, device) == 0 && device.drains == 1 && !run.can_activate());
  require(run.start(instrument, device, {120, 1, 1, 4, 0, 0}) == 0);
  require(run.active() && run.can_activate() && device.drops == 1 && device.prepares == 2);
  require(instrument.lifecycle() == native_host::Lifecycle::Running);
  pf_tuning_bank_info(instrument.engine(), bank.data());
  require(bank[1] == slots.size());
}

struct Engine {
  pf_engine* value = pf_create(8000, PF_PRACTICE, 32, 30, 4);
  Engine() {
    require(value);
    pf_effect_definition effect{PF_EFFECT_SLAPBACK, 1, {{100, 0, .25}}};
    require(pf_prepare_live_effects(value, &effect, 1, 1) == 0);
    auto bytes = compiled_packet();
    require(pf_load_compiled_bytes(value, bytes.data(), uint32_t(bytes.size())) == 0);
    require(pf_set_microphone(value, 1) == 0);
    require(pf_start(value, 120, 1, 1, 4, 0, 0) == 0);
  }
  ~Engine() { pf_destroy(value); }
  double frame() const { std::array<double, PF_FIELDS> state{}; pf_snapshot(value, state.data()); return state[PF_FRAME]; }
};
}
int main() {
  verify_click_routing(true);
  verify_click_routing(false);
  verify_idle_monitor();
  verify_tambourine_audition();
  verify_tambourine_retrigger_during_drain();
  verify_start_during_tuning_utility_drain();
  native_host::Instrument instrument({8000, 32, 30, 509, true});
  native_host::Profiles profiles{}; profiles.revisions.fill(1);
  auto packet = compiled_packet();
  require(instrument.lifecycle() == native_host::Lifecycle::Stopped);
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), profiles));
  auto* original = instrument.engine();
  std::array<uint8_t, 8> invalid{};
  require(!instrument.prepare(invalid.data(), invalid.size(), profiles));
  require(instrument.engine() == original && instrument.lifecycle() == native_host::Lifecycle::Prepared);
  require(instrument.start({120, 1, 1, 4, 0, 0}));
  require(!instrument.prepare(packet.data(), uint32_t(packet.size()), profiles));
  std::array<float, 509> test_input{};
  require(instrument.render(test_input.data(), 127) == 0 && instrument.pending() == 127);
  std::array<double, PF_FIELDS> before_jiggle{}, after_jiggle{};
  pf_snapshot(instrument.engine(), before_jiggle.data());
  require(instrument.set_jiggle_thresholds(4, 2) == 0);
  pf_snapshot(instrument.engine(), after_jiggle.data());
  require(after_jiggle == before_jiggle && instrument.engine() == original && instrument.pending() == 127 && instrument.lifecycle() == native_host::Lifecycle::Running);
  require(instrument.set_jiggle_thresholds(4, 1) < 0 && std::strstr(pf_error(instrument.engine()), "Stop transport"));
  require(instrument.set_jiggle_thresholds(4, 2) == 0 && instrument.engine() == original && instrument.pending() == 127);
  instrument.stop();
  require(instrument.pending() == 0 && instrument.lifecycle() == native_host::Lifecycle::Prepared);
  require(instrument.start({120, 0, 1, 1, 0, 0}));
  Sink tail{{}, 17};
  while (instrument.lifecycle() == native_host::Lifecycle::Running) {
    require(instrument.render(test_input.data(), 509) == 0);
    if (instrument.lifecycle() == native_host::Lifecycle::Running)
      while (instrument.pending()) require(instrument.write(write_short, &tail) > 0);
  }
  require(instrument.lifecycle() == native_host::Lifecycle::Prepared && instrument.pending() == 509);
  require(!instrument.start({120, 0, 1, 1, 0, 0}));
  while (instrument.pending()) require(instrument.write(write_short, &tail) > 0);
  require(instrument.prepare_profiles(profiles));
  require(instrument.start({120, 0, 1, 1, 0, 0}));
  instrument.stop();
  native_host::AlsaRun run;
  StatefulDevice device;
  const native_host::Start start{120, 0, 1, 1, 0, 0};
  require(run.start(instrument, device, start) == 0);
  device.read();
  while (instrument.lifecycle() == native_host::Lifecycle::Running) {
    require(instrument.render(test_input.data(), 509) == 0);
    if (instrument.lifecycle() == native_host::Lifecycle::Running)
      while (instrument.pending()) require(instrument.write(StatefulDevice::write, &device) > 0);
  }
  auto before = device.written;
  require(run.start(instrument, device, start) == -1 && device.prepares == 1);
  require(run.complete(instrument, device) == 0 && device.drains == 0);
  while (instrument.pending()) {
    require(instrument.write(StatefulDevice::write, &device) > 0);
    if (instrument.pending()) require(run.complete(instrument, device) == 0 && device.drains == 0);
  }
  require(device.written - before == 509);
  device.hold_drain = true;
  require(run.complete(instrument, device) == 0 && device.drains == 1 && device.drops == 0);
  require(run.active() && run.start(instrument, device, start) == -1 && device.prepares == 1);
  require(instrument.prepare(packet.data(), uint32_t(packet.size()), profiles));
  require(run.utility(instrument, device) == 0 && device.prepares == 1 && device.drops == 0);
  device.hold_drain = false;
  require(run.complete(instrument, device) == 0 && !run.active() && device.drains == 1);
  require(run.start(instrument, device, start) == 0);
  device.read();
  require(instrument.render(test_input.data(), 509) == 0);
  require(instrument.write(StatefulDevice::write, &device) > 0);
  instrument.stop();
  require(run.drop(device) == 0 && instrument.pending() == 0 && device.drops == 1 && device.drains == 1);
  require(run.start(instrument, device, start) == 0);
  device.read();
  require(instrument.render(test_input.data(), 509) == 0);
  require(instrument.write(StatefulDevice::write, &device) > 0);
  require(instrument.control(4, 0) == 0);
  require(run.drop(device) == 0 && instrument.pending() == 0 && device.drops == 2 && device.drains == 1);
  instrument.stop();
  require(run.drop(device) == 0);
  std::array<double, PF_TUNER_FIELDS> tuner{};
  pf_tuner_info(instrument.engine(), tuner.data());
  auto revision = [&] { pf_tuner_info(instrument.engine(), tuner.data()); return uint32_t(tuner[PF_TUNER_REVISION]); };
  require(instrument.tuner(0, revision(), 60, 0) == 0);
  require(instrument.tuner(1, revision(), 0, 0) == 0);
  require(instrument.lifecycle() == native_host::Lifecycle::Prepared && instrument.audio_needed());
  const auto prepares = device.prepares;
  require(run.utility(instrument, device) == 0 && device.prepares == prepares + 1);
  device.read();
  Sink cue{{}, 17};
  while (instrument.audio_needed()) {
    require(instrument.render(test_input.data(), 509) == 0);
    while (instrument.pending()) {
      require(run.complete(instrument, device) == 0);
      require(instrument.write(write_short, &cue) > 0);
    }
  }
  require(!cue.samples.empty() && std::all_of(cue.samples.begin(), cue.samples.end(), [](float value) { return value == 0.f; }));
  revision(); require(tuner[PF_TUNER_PREVIEW_KIND] == 0);
  device.playback = StatefulDevice::State::Running;
  require(run.complete(instrument, device) == 0 && !run.active());
  const auto stale = revision();
  require(instrument.tuner(3, stale, 1, 0) == 0);
  require(run.utility(instrument, device) == 0);
  device.read();
  require(instrument.render(test_input.data(), 509) == 0);
  require(instrument.tuner(2, stale, 0, 0) < 0);
  require(instrument.tuner(2, revision(), 0, 0) == 0);
  revision(); require(tuner[PF_TUNER_STEP] == 1);
  require(instrument.write(StatefulDevice::write, &device) > 0);
  require(run.complete(instrument, device) == 0 && instrument.pending() > 0);
  require(instrument.control(4, 0) == 0 && !instrument.audio_needed() && instrument.pending() == 0);
  require(run.drop(device) == 0);
  require(instrument.tuner(1, stale, 0, 0) < 0);
  require(instrument.tuner(1, revision(), 0, 0) == 0);
  require(run.utility(instrument, device) == 0);
  device.read();
  require(instrument.render(test_input.data(), 128) == 0);
  require(instrument.write(StatefulDevice::write, &device) > 0 && instrument.pending() > 0);
  const auto before_start_prepares = device.prepares;
  const auto before_start_drops = device.drops;
  require(run.start(instrument, device, start) == 0);
  require(instrument.pending() == 0 && device.prepares == before_start_prepares + 1 && device.drops == before_start_drops + 1);
  revision(); require(tuner[PF_TUNER_PREVIEW_KIND] == 0 && tuner[PF_TUNER_LISTENING] == 0);
  require(instrument.tuner(PF_TUNER_CLOSE, revision(), 0, 0) == 0 && instrument.lifecycle() == native_host::Lifecycle::Running);
  instrument.stop();
  require(run.drop(device) == 0);
  Engine engine;
  AudioPump pump(engine.value, 509);
  std::array<float, 509> input{}; input.fill(.25f);
  Sink sink{{}, 17};
  for (uint32_t frames : {1u, 127u, 509u, 33u, 256u}) {
    double before = engine.frame();
    require(pump.render(input.data(), frames) == 0);
    require(engine.frame() == before + frames);
    require(pump.render(input.data(), frames) < 0);
    while (pump.pending()) {
      require(pump.write(write_short, &sink) > 0);
      require(engine.frame() == before + frames);
    }
  }
  require(sink.samples.size() == 2 * (1 + 127 + 509 + 33 + 256));
  require(std::any_of(sink.samples.begin(), sink.samples.end(), [](float sample) { return std::abs(sample) > .001; }));
  require(pump.render(input.data(), 510) < 0);
  require(pump.render(input.data(), 127) == 0);
  pf_stop(engine.value);
  pump.discard();
  require(pump.pending() == 0);
  Engine capture;
  require(pf_set_click_gain(capture.value, 0) == 0);
  AudioPump capture_pump(capture.value, 509);
  Sink captured{{}, 23};
  require(pf_control(capture.value, 0, 0, nullptr, 0) == 0);
  auto reach = [&](int bar) {
    for (;;) {
      std::array<double, PF_FIELDS> state{}; pf_snapshot(capture.value, state.data());
      if (state[PF_PHASE] == PF_PLAYING && state[PF_BAR_NUMBER] == bar) break;
      require(capture_pump.render(input.data(), 1) == 0);
      require(capture_pump.write(write_short, &captured) == 1);
    }
  };
  reach(1);
  require(pf_control(capture.value, 0, 0, nullptr, 0) == 0);
  reach(2);
  std::array<double, PF_TAKE_FIELDS> take{}; pf_compiled_take_info(capture.value, 0, take.data());
  require(take[PF_TAKE_READY] == 1 && take[PF_TAKE_LENGTH] == 16000);
  captured.samples.clear();
  require(capture_pump.render(input.data(), 127) == 0);
  while (capture_pump.pending()) require(capture_pump.write(write_short, &captured) > 0);
  for (size_t i = 0; i < captured.samples.size(); i += 2) {
    require(std::abs(captured.samples[i] - .5625f) < 1e-6f);
    require(captured.samples[i + 1] == 0.f);
  }
  std::puts("native PCM short writes, capture, playback and effects passed");
}
