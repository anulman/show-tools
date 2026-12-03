#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>

namespace performance_input {

struct BarJumpRelease {
  double pressed_frame;
  std::optional<int> target_bar;
};

class BarJumpGesture {
 public:
  bool begin(uint64_t owner, double pressed_frame, int bar) {
    if (!owner || owner_ || bar < 1) return false;
    owner_ = owner;
    pressed_frame_ = pressed_frame;
    starting_bar_ = bar;
    return true;
  }

  bool move(uint64_t owner, double signed_travel, int first_bar, int last_bar) {
    if (!owns(owner)) return false;
    const int bar = target_bar_.value_or(starting_bar_);
    const double travel = remainder_ + signed_travel;
    const double steps = std::trunc(travel / counts_per_bar);
    const int target = int(std::clamp(double(bar) + steps, double(first_bar), double(last_bar)));
    remainder_ = std::fmod(travel, counts_per_bar);
    if ((target == first_bar && remainder_ < 0) || (target == last_bar && remainder_ > 0))
      remainder_ = 0;
    if (steps != 0) target_bar_ = target;
    return true;
  }

  std::optional<int> preview_target() const {
    if (!owner_) return std::nullopt;
    return target_bar_.value_or(starting_bar_);
  }

  std::optional<BarJumpRelease> release(uint64_t owner) {
    if (!owns(owner)) return std::nullopt;
    BarJumpRelease result{pressed_frame_, target_bar_};
    reset();
    return result;
  }

  void cancel(uint64_t owner) {
    if (owns(owner)) reset();
  }

  void reset() { *this = {}; }

 private:
  static constexpr double counts_per_bar = 48;

  bool owns(uint64_t owner) const { return owner != 0 && owner == owner_; }

  uint64_t owner_ = 0;
  double pressed_frame_ = 0;
  int starting_bar_ = 0;
  std::optional<int> target_bar_;
  double remainder_ = 0;
};

} // namespace performance_input
