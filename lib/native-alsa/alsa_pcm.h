#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>

namespace native_alsa {

enum class SampleFormat { S32LE, FloatLE };
enum class Direction { Capture, Playback };

struct UsbIdentity {
  std::string by_id;
  std::string serial;
  std::string vendor;
  std::string product;
  std::string card_id;
  unsigned pcm_device;
  std::string monitor_off;
};

struct Config {
  std::string capture_device;
  std::string playback_device;
  unsigned sample_rate;
  unsigned capture_channels;
  unsigned input_channel;
  unsigned period_frames;
  unsigned buffer_frames;
  unsigned max_block_frames;
  SampleFormat format;
  std::optional<UsbIdentity> identity = std::nullopt;
};

struct Parameters {
  unsigned sample_rate;
  unsigned channels;
  unsigned long period_frames;
  unsigned long buffer_frames;
  SampleFormat format;
};

struct PcmLevel {
  double peak = 0;
  uint32_t nonzero = 0;
  uint32_t nonfinite = 0;
};

struct PlaybackWrite {
  long raw_result = 0;
  std::optional<int> recovery;
  PcmLevel right_offered;
  PcmLevel right_accepted;
};

template <class Sample>
void measure_playback(PlaybackWrite& observation, const Sample* stereo,
                      std::size_t frames, double scale) {
  const std::size_t accepted = observation.raw_result > 0
    ? std::min(frames, std::size_t(observation.raw_result)) : 0;
  PcmLevel level;
  for (std::size_t i = 0; i < frames; ++i) {
    const double right = double(stereo[2 * i + 1]) * scale;
    if (std::isfinite(right)) {
      level.peak = std::max(level.peak, std::abs(right));
      level.nonzero += right != 0;
    } else {
      ++level.nonfinite;
    }
    if (i + 1 == accepted) observation.right_accepted = level;
  }
  observation.right_offered = level;
}

class AlsaPcm {
 public:
  static std::unique_ptr<AlsaPcm> open(const Config& config, std::string& error);
  ~AlsaPcm();
  AlsaPcm(const AlsaPcm&) = delete;
  AlsaPcm& operator=(const AlsaPcm&) = delete;

  // Returns frames transferred, zero after a recovered xrun, or a negative device error.
  // A second xrun without progress is terminal. Buffers are caller-owned.
  long read(float* mono, std::size_t frames);
  long write(const float* stereo, std::size_t frames, PlaybackWrite* observation = nullptr);
  int recover(Direction direction, int error);
  int drop();
  // Returns 1 while playback drains, 0 when stopped, or a negative error.
  int finish();
  int prepare();
  const Parameters& capture_parameters() const;
  const Parameters& playback_parameters() const;

 private:
  struct Impl;
  explicit AlsaPcm(std::unique_ptr<Impl> impl);
  std::unique_ptr<Impl> impl_;
};

}  // namespace native_alsa
