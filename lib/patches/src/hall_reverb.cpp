#include "patch_engine.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <new>

namespace patches {
namespace {
constexpr ParameterDescriptor parameters[] = {{"wet", 0, 1, .51}};
constexpr double decay_seconds = 2.45;
constexpr double release_seconds = 5;
constexpr double tau = 6.283185307179586;
constexpr std::array delay_seconds{.035, .0067, .0103, .0151, .0371, .0533, .0617, .0799};

class HallReverb final : public Effect {
 public:
  HallReverb(double rate, double wet) noexcept
    : descriptor_{"hall_reverb", 1, 0, wet ? uint64_t(std::ceil(rate * release_seconds)) : 0,
                  parameters, 1, true, true},
      rate_(rate), wet_(float(wet)), low_alpha_(float(1 - std::exp(-tau * 165 / rate))),
      high_alpha_(float(1 - std::exp(-tau * 5100 / rate))),
      damping_alpha_(float(1 - std::exp(-tau * 3400 / rate))) {
    for (size_t index = 0; index < lengths_.size(); ++index) {
      offsets_[index] = capacity_;
      lengths_[index] = uint32_t(std::round(rate * delay_seconds[index]));
      capacity_ += lengths_[index];
    }
    for (size_t index = 0; index < feedback_.size(); ++index) {
      feedback_[index] = float(std::pow(.001, lengths_[index + 4] / (rate * decay_seconds)));
    }
    rings_.reset(new (std::nothrow) float[capacity_]{});
  }

  bool prepared() const noexcept { return bool(rings_); }
  const EffectDescriptor& descriptor() const noexcept override { return descriptor_; }

  Stereo process(Stereo input) noexcept override {
    if (wet_ == 0) return input;
    const float send = .5f * input.left + .5f * input.right;
    if (send != 0) {
      remaining_ = descriptor_.maximum_tail_frames;
    } else if (!remaining_) {
      return input;
    }
    low_ += low_alpha_ * (send - low_);
    high_ += high_alpha_ * (send - low_ - high_);
    const float early = exchange(0, high_);
    float diffuse = early;
    for (size_t line = 1; line < 4; ++line) {
      const float delayed = current(line);
      const float feed = diffuse + .63f * delayed;
      diffuse = delayed - .63f * feed;
      exchange(line, feed);
    }
    for (size_t line = 0; line < 4; ++line) {
      damped_[line] += damping_alpha_ * (current(line + 4) - damped_[line]);
    }
    const auto [a, b, c, d] = damped_;
    const std::array mixed{.5f * (a+b+c+d), .5f * (a-b+c-d), .5f * (a+b-c-d), .5f * (a-b-c+d)};
    for (size_t line = 0; line < 4; ++line) {
      const float feed = line % 2 ? -.35f * diffuse : .35f * diffuse;
      exchange(line + 4, feed + feedback_[line] * mixed[line]);
    }
    const float return_gain = 2.5f * wet_;
    const Stereo output{
      input.left + return_gain * (.20f * early + .88f * mixed[1]),
      input.right + return_gain * (.12f * early + .88f * mixed[2])
    };
    if (send == 0 && --remaining_ == 0) reset();
    return output;
  }

  void reset() noexcept override {
    std::fill_n(rings_.get(), capacity_, 0.f);
    cursors_.fill(0);
    damped_.fill(0.f);
    low_ = high_ = 0.f;
    remaining_ = 0;
  }

  bool compatible(const Effect& other) const noexcept override {
    const auto* candidate = dynamic_cast<const HallReverb*>(&other);
    return candidate && rate_ == candidate->rate_ && wet_ == candidate->wet_;
  }

  std::unique_ptr<Effect> snapshot() const noexcept override {
    auto result = make_hall_reverb(rate_, wet_);
    if (result) static_cast<HallReverb*>(result.get())->copy_state(*this);
    return result;
  }

  size_t memory_bytes() const noexcept override { return sizeof(*this) + capacity_ * sizeof(float); }

 private:
  float current(size_t line) const noexcept { return rings_[offsets_[line] + cursors_[line]]; }

  float exchange(size_t line, float value) noexcept {
    const float previous = current(line);
    rings_[offsets_[line] + cursors_[line]] = value;
    if (++cursors_[line] == lengths_[line]) cursors_[line] = 0;
    return previous;
  }

  void copy_state(const Effect& other) noexcept override {
    const auto& reverb = static_cast<const HallReverb&>(other);
    std::copy_n(reverb.rings_.get(), capacity_, rings_.get());
    cursors_ = reverb.cursors_;
    damped_ = reverb.damped_;
    low_ = reverb.low_;
    high_ = reverb.high_;
    remaining_ = reverb.remaining_;
  }

  EffectDescriptor descriptor_;
  double rate_;
  float wet_, low_alpha_, high_alpha_, damping_alpha_;
  uint64_t remaining_ = 0;
  uint32_t capacity_ = 0;
  std::array<uint32_t, 8> lengths_{}, offsets_{}, cursors_{};
  std::array<float, 4> feedback_{}, damped_{};
  float low_ = 0, high_ = 0;
  std::unique_ptr<float[]> rings_;
};
}

std::unique_ptr<Effect> make_hall_reverb(double rate, double wet) noexcept {
  if (!std::isfinite(rate) || rate < 1000 || rate > 384000 ||
      !std::isfinite(wet) || wet < 0 || wet > 1) return nullptr;
  auto effect = std::unique_ptr<HallReverb>(new (std::nothrow) HallReverb(rate, wet));
  if (!effect || !effect->prepared()) return nullptr;
  return effect;
}
}
