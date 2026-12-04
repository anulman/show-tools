#include "drunk_girls_rock_guitar.h"
#include "drunk_girls_cabinet.h"
#include "tribulations_guitar.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <new>

namespace patches {
namespace {
constexpr double tau = 6.2831853071795864769;
constexpr double cabinet_rate = 48000;
constexpr size_t cabinet_taps = std::size(drunk_girls::cabinet_impulse);
constexpr size_t maximum_taps = cabinet_taps * 4;
constexpr int oversampling = 4;

struct Biquad {
  enum class Response { highpass, lowpass, peak };

  Biquad(Response response, double rate, double frequency, double q, double gain_db = 0) noexcept {
    const double angle = tau * frequency / rate;
    const double cosine = std::cos(angle);
    const double alpha = std::sin(angle) / (2 * q);
    const double gain = std::pow(10., gain_db / 40);
    const double denominator = 1 + alpha / gain;
    a1 = -2 * cosine / denominator;
    a2 = (1 - alpha / gain) / denominator;
    if (response == Response::peak) {
      b0 = (1 + alpha * gain) / denominator;
      b1 = a1;
      b2 = (1 - alpha * gain) / denominator;
    } else {
      const double sign = response == Response::lowpass ? 1 : -1;
      b0 = (1 - sign * cosine) / (2 * denominator);
      b1 = 2 * sign * b0;
      b2 = b0;
    }
  }

  double process(double input) noexcept {
    const double output = b0 * input + z1;
    z1 = b1 * input - a1 * output + z2;
    z2 = b2 * input - a2 * output;
    return output;
  }

  void reset() noexcept { z1 = z2 = 0; }

  double b0, b1, b2, a1, a2;
  double z1 = 0, z2 = 0;
};
using Response = Biquad::Response;

struct Amp {
  explicit Amp(double rate) noexcept:
    input_cut(Response::highpass, rate, 88, .69), formant(Response::peak, rate, 570, .9, -4),
    fuzz_low(Response::lowpass, rate, 540, .707),
    anti_alias_low(Response::lowpass, rate * oversampling, .24 * rate, .5412),
    anti_alias_high(Response::lowpass, rate * oversampling, .24 * rate, 1.3066),
    output_cut(Response::highpass, rate, 85, .707),
    attack(-std::expm1(-1 / (.004 * rate))), release(-std::expm1(-1 / (.042 * rate))) {}

  double process(double source) noexcept {
    const double input = formant.process(input_cut.process(source));
    const double power = input * input;
    input_power += (power - input_power) * (power > input_power ? attack : release);
    const double noise_gate = input_power / (input_power + .0000012);
    const double drive = 150 / (1 + .31 * input_power / (input_power + .00016));
    const double signal = input * (.045 + .955 * noise_gate) * drive;
    const double fuzz = fuzz_low.process(signal);
    const double increment = (signal - previous_signal) / oversampling;
    const double fuzz_increment = (fuzz - previous_fuzz) / oversampling;
    double saturated = 0;
    for (int i = 0; i < oversampling; ++i) {
      previous_signal += increment;
      previous_fuzz += fuzz_increment;
      const double first_stage = std::tanh(previous_signal + .35) - first_bias;
      const double second_stage = std::tanh(1.5 * (.72 * first_stage + .28 * previous_signal) - .112) - second_bias;
      const double fuzz_stage = std::clamp(6.2 * previous_fuzz + .3782, -1., 1.) - .3782;
      saturated = anti_alias_high.process(anti_alias_low.process(second_stage + .47 * fuzz_stage));
    }
    previous_signal = signal;
    previous_fuzz = fuzz;
    return .22 * output_cut.process(saturated);
  }

  void reset() noexcept {
    input_cut.reset();
    formant.reset();
    fuzz_low.reset();
    anti_alias_low.reset();
    anti_alias_high.reset();
    output_cut.reset();
    input_power = previous_signal = previous_fuzz = 0;
  }

  Biquad input_cut, formant, fuzz_low, anti_alias_low, anti_alias_high, output_cut;
  double attack, release;
  double first_bias = std::tanh(.35), second_bias = std::tanh(-.112);
  double input_power = 0, previous_signal = 0, previous_fuzz = 0;
};

struct Cabinet {
  explicit Cabinet(double rate) noexcept {
    const double ratio = cabinet_rate / rate;
    for (size_t i = 0; i < maximum_taps; ++i) {
      const double source = i * ratio;
      const auto index = size_t(source);
      if (index + 1 >= cabinet_taps) break;
      const double left = drunk_girls::cabinet_impulse[index];
      const double right = drunk_girls::cabinet_impulse[index + 1];
      taps[count++] = float(ratio * (left + (source - index) * (right - left)));
    }
  }

  float process(float input) noexcept {
    history[position] = history[position + count] = input;
    const float* samples = history.data() + position + 1;
    float sum = 0;
    for (size_t i = 0; i < count; ++i) sum += samples[i] * taps[count - 1 - i];
    if (++position == count) position = 0;
    return sum;
  }

  std::array<float, maximum_taps> taps{};
  std::array<float, maximum_taps * 2> history{};
  size_t position = 0, count = 0;
};

struct Pick {
  explicit Pick(double rate) noexcept:
    edge(Response::highpass, rate, 860, .707),
    noise_low(Response::lowpass, rate, 3600, .707), noise_high(Response::highpass, rate, 760, .707),
    rise(-std::expm1(-1 / (.004 * rate))), settle(std::exp(-1 / (.023 * rate))),
    damp(std::exp(-1 / (.28 * rate))) {}

  double process(double input, double cabinet_signal, double power) noexcept {
    const bool audible = power > .0000018;
    if (audible && !has_picked) {
      scrape = brightness = ramp = 1;
      random_state = 84983;
    }
    has_picked |= audible;
    random_state ^= random_state << 13;
    random_state ^= random_state >> 17;
    random_state ^= random_state << 5;
    const double noise = 2 * (random_state >> 8) / 16777215. - 1;
    const double picked = noise_low.process(noise_high.process(noise));
    const double upper_mids = edge.process(cabinet_signal);
    const double body = 1 + .65 * brightness;
    const double result = cabinet_signal * (1 + .24 * brightness) + (.18 + .93 * brightness) * upper_mids
      + .48 * picked * scrape * (1 - ramp) * std::min(1., 112 * std::abs(input) + 80 * std::sqrt(power));
    ramp *= 1 - rise;
    scrape *= settle;
    brightness *= damp;
    return result * body;
  }

  void reset() noexcept {
    edge.reset();
    noise_low.reset();
    noise_high.reset();
    scrape = brightness = ramp = 0;
    random_state = 84983;
    has_picked = false;
  }

  Biquad edge, noise_low, noise_high;
  double rise, settle, damp;
  double scrape = 0, brightness = 0, ramp = 0;
  uint32_t random_state = 84983;
  bool has_picked = false;
};

struct PhraseRelease {
  explicit PhraseRelease(double rate) noexcept:
    low_cut(Response::highpass, rate, 95, .707),
    smooth(-std::expm1(-1 / (.004 * rate))), peak_decay(std::exp(-1 / (.24 * rate))) {}

  static double knee(double level, double closed, double open) noexcept {
    const double gain = std::clamp((level - closed) / (open - closed), 0., 1.);
    return gain * gain * (3 - 2 * gain);
  }

  double process(double input, double cabinet, double string) noexcept {
    const double signal = low_cut.process(input);
    power += smooth * (signal * signal - power);
    peak = std::max(power, peak_decay * peak);
    const double level = power / std::max(peak, .000025);
    return knee(level, .018, .085) * cabinet + knee(level, .055, .30) * string;
  }

  void reset() noexcept {
    low_cut.reset();
    power = peak = 0;
  }

  Biquad low_cut;
  double smooth, peak_decay;
  double power = 0, peak = 0;
};

class DrunkGirlsRockGuitar final : public Effect {
 public:
  DrunkGirlsRockGuitar(double rate, RockGuitarArticulation articulation, std::unique_ptr<Rack> strings) noexcept:
    descriptor_{articulation == RockGuitarArticulation::phrase ? "drunk_girls_rock_phrase" : "drunk_girls_rock_hold",
      1, 0, (strings ? strings->maximum_tail_frames() : uint64_t(rate / 4)) + maximum_taps, nullptr, 0, true, true},
    rate_(rate), articulation_(articulation), strings_(std::move(strings)), amp_(rate), cabinet_(rate), pick_(rate),
    held_presence_(Response::peak, rate, 985, .67, 7), phrase_release_(rate) {}

  const EffectDescriptor& descriptor() const noexcept override { return descriptor_; }

  Stereo process(Stereo input) noexcept override {
    const double mono = .5 * (double(input.left) + input.right);
    if (mono == 0) {
      if (silent_frames_ == descriptor_.maximum_tail_frames) return {};
      if (++silent_frames_ == descriptor_.maximum_tail_frames) {
        reset();
        silent_frames_ = descriptor_.maximum_tail_frames;
        return {};
      }
    } else silent_frames_ = 0;
    const double driven = amp_.process(mono);
    const bool held = articulation_ == RockGuitarArticulation::held_note;
    const double clean_gain = held ? 7.5 : 5.5;
    const double mic = cabinet_.process(float(driven + clean_gain * mono));
    const float string_input = float(std::clamp(5 * mono, -1., 1.));
    const auto string = strings_ ? strings_->process({string_input, string_input}) : Stereo{};
    const double strings = .5 * (string.left + string.right);
    const double sample = held
      ? held_presence_.process(.65 * pick_.process(mono, mic, amp_.input_power) + 1.1 * strings)
      : phrase_release_.process(mono, .65 * mic, 2.8 * strings);
    const float output = float(std::clamp(sample, -.985, .985));
    return {output, output};
  }

  void reset() noexcept override {
    amp_.reset();
    cabinet_.history.fill(0);
    cabinet_.position = 0;
    pick_.reset();
    held_presence_.reset();
    phrase_release_.reset();
    if (strings_) strings_->reset();
    silent_frames_ = 0;
  }

  bool compatible(const Effect& other) const noexcept override {
    const auto* candidate = dynamic_cast<const DrunkGirlsRockGuitar*>(&other);
    return candidate && rate_ == candidate->rate_ && articulation_ == candidate->articulation_;
  }

  std::unique_ptr<Effect> snapshot() const noexcept override {
    auto strings = strings_ ? strings_->snapshot() : nullptr;
    if (strings_ && !strings) return nullptr;
    auto result = std::unique_ptr<DrunkGirlsRockGuitar>(new (std::nothrow) DrunkGirlsRockGuitar(rate_, articulation_, std::move(strings)));
    if (!result) return nullptr;
    result->amp_ = amp_;
    result->cabinet_ = cabinet_;
    result->pick_ = pick_;
    result->held_presence_ = held_presence_;
    result->phrase_release_ = phrase_release_;
    result->silent_frames_ = silent_frames_;
    return result;
  }

  size_t memory_bytes() const noexcept override { return sizeof(*this) + (strings_ ? strings_->memory_bytes() : 0); }

 private:
  void copy_state(const Effect& other) noexcept override {
    const auto& source = static_cast<const DrunkGirlsRockGuitar&>(other);
    amp_ = source.amp_;
    cabinet_ = source.cabinet_;
    pick_ = source.pick_;
    held_presence_ = source.held_presence_;
    phrase_release_ = source.phrase_release_;
    if (strings_) strings_->copy_state(*source.strings_);
    silent_frames_ = source.silent_frames_;
  }

  EffectDescriptor descriptor_;
  double rate_;
  RockGuitarArticulation articulation_;
  std::unique_ptr<Rack> strings_;
  Amp amp_;
  Cabinet cabinet_;
  Pick pick_;
  Biquad held_presence_;
  PhraseRelease phrase_release_;
  uint64_t silent_frames_ = 0;
};
}

std::unique_ptr<Effect> make_drunk_girls_rock_guitar(double rate, RockGuitarArticulation articulation) noexcept {
  if (!std::isfinite(rate) || rate < 8000 || rate > 192000
    || (articulation != RockGuitarArticulation::phrase && articulation != RockGuitarArticulation::held_note)) return nullptr;
  std::unique_ptr<Rack> strings;
  if (rate >= 16000) {
    std::unique_ptr<Effect> stage[]{make_tribulations_guitar(rate)};
    strings = Rack::create(stage, 1);
    if (!strings) return nullptr;
  }
  return std::unique_ptr<Effect>(new (std::nothrow) DrunkGirlsRockGuitar(rate, articulation, std::move(strings)));
}
}
