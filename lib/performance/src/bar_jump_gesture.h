#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

namespace performance_input {

struct JumpTarget {
  int count;
  bool bar_jump;
};

struct BarJumpRelease {
  double pressed_frame;
  bool armed;
  std::optional<JumpTarget> target;
};

class BarJumpGesture {
 public:
  static constexpr double hold_seconds = .350;

  void begin(uint64_t owner, double frame, int bar) {
    if (!owner || owner_ || bar < 1) return;
    owner_ = owner;
    pressed_frame_ = frame;
    starting_bar_ = bar;
  }

  bool arm(double frame, double rate) {
    if (!owner_ || armed_ || frame - pressed_frame_ < hold_seconds * rate) return false;
    armed_ = true;
    return true;
  }

  bool armed() const { return armed_; }
  bool tracks_current_count() const { return armed_ && !target_bar_ && beat_offset_ != 0; }
  std::optional<int> bar_target() const { return target_bar_; }

  bool move(uint64_t owner, double signed_travel, int first_bar, int last_bar) {
    if (!owns(owner) || !armed_) return false;
    const int bar = target_bar_.value_or(starting_bar_);
    const double travel = remainder_ + signed_travel;
    const double steps = std::trunc(travel / counts_per_bar);
    if (steps != 0) target_bar_ = int(std::clamp(double(bar) + steps, double(first_bar), double(last_bar)));
    remainder_ = std::fmod(travel, counts_per_bar);
    if ((target_bar_.value_or(bar) == first_bar && remainder_ < 0) || (target_bar_.value_or(bar) == last_bar && remainder_ > 0))
      remainder_ = 0;
    return true;
  }

  bool shift(uint64_t owner, int delta, int nearest, int start, int end, int meter) {
    if (!owns(owner) || !armed_) return false;
    const int base = base_count(nearest, meter, start);
    beat_offset_ = std::clamp(base + beat_offset_ + delta, 0, (end - start + 1) * meter - 1) - base;
    return true;
  }

  std::optional<JumpTarget> preview(int nearest, int start, int end, int meter) const {
    if (!armed_) return std::nullopt;
    const int base = target_bar_ || beat_offset_ ? base_count(nearest, meter, start) : (starting_bar_ - start) * meter;
    return JumpTarget{std::clamp(base + beat_offset_, 0, (end - start + 1) * meter - 1), target_bar_.has_value()};
  }

  std::optional<BarJumpRelease> release(uint64_t owner, int nearest, int start, int end, int meter) {
    if (!owns(owner)) return std::nullopt;
    BarJumpRelease result{pressed_frame_, armed_, target_bar_ || beat_offset_ ? preview(nearest, start, end, meter) : std::nullopt};
    reset();
    return result;
  }

  void cancel(uint64_t owner) {
    if (owns(owner)) reset();
  }

  void reset() { *this = {}; }

 private:
  static constexpr double counts_per_bar = 48;

  int base_count(int nearest, int meter, int start) const {
    return target_bar_ ? (*target_bar_ - start) * meter : nearest;
  }

  bool owns(uint64_t owner) const { return owner != 0 && owner == owner_; }

  uint64_t owner_ = 0;
  double pressed_frame_ = 0;
  int starting_bar_ = 0, beat_offset_ = 0;
  std::optional<int> target_bar_;
  bool armed_ = false;
  double remainder_ = 0;
};

} // namespace performance_input
