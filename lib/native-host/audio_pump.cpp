#include "audio_pump.h"
#include <algorithm>

namespace native_host {
AudioPump::AudioPump(pf_engine* engine, uint32_t capacity)
  : engine_(engine), capacity_(capacity), sample_left_(capacity), sample_right_(capacity),
    live_left_(capacity), live_right_(capacity), click_(capacity),
    recording_(size_t(capacity) * 2), device_(size_t(capacity) * 2) {}

int AudioPump::render(const float* input, uint32_t frames, bool monitor, uint32_t monitor_profile) {
  if (!engine_ || !frames || frames > capacity_ || pending()) return -1;
  std::fill_n(sample_left_.data(), frames, 0);
  std::fill_n(sample_right_.data(), frames, 0);
  std::fill_n(live_left_.data(), frames, 0);
  std::fill_n(live_right_.data(), frames, 0);
  std::fill_n(click_.data(), frames, 0);
  song_offset_ = song_frames_ = 0;
  if ((!monitor || pf_audio_needed(engine_)) &&
      pf_process_stems_with_song_span(engine_, input, sample_left_.data(), sample_right_.data(),
                       live_left_.data(), live_right_.data(), click_.data(), frames, &song_offset_, &song_frames_) < 0) return -1;
  if (monitor && pf_render_idle_monitor_voice(engine_, monitor_profile, input, live_left_.data(), live_right_.data(), frames) < 0) return -1;
  for (uint32_t i = 0; i < frames; ++i) {
    const float left = sample_left_[i] + live_left_[i];
    const float right = sample_right_[i] + live_right_[i];
    recording_[i * 2] = left;
    recording_[i * 2 + 1] = right;
    const float music = (left + right) * 0.5f;
    device_[i * 2] = music;
    device_[i * 2 + 1] = music + click_[i];
  }
  offset_ = 0;
  length_ = frames;
  return 0;
}
int64_t AudioPump::write(Write sink, void* context) {
  if (!sink || !pending()) return -1;
  int64_t written = sink(context, device_.data() + size_t(offset_) * 2, pending());
  if (written < 0 || uint64_t(written) > pending()) return -1;
  offset_ += uint32_t(written);
  return written;
}
void AudioPump::discard() { offset_ = length_ = 0; }
uint32_t AudioPump::pending() const { return length_ - offset_; }
uint32_t AudioPump::capacity() const { return capacity_; }
}
