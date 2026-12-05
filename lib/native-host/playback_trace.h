#pragma once

#include "alsa_pcm.h"
#include "spsc_queue.h"
#include <array>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <optional>
#include <thread>

namespace native_host {
class PlaybackTrace {
public:
  static std::unique_ptr<PlaybackTrace> open(const char* directory, const char* sink,
      double sample_rate, const std::array<uint8_t, 16>& host_epoch);
  ~PlaybackTrace();

  bool enabled() const { return accepting_.load(std::memory_order_relaxed); }
  void beat(uint64_t run, const double* event);
  void write(uint64_t run, uint64_t frame, bool performance, uint32_t requested,
             int64_t result, const native_alsa::PlaybackWrite& observation);

private:
  struct Beat { double id, frame, clock_epoch; bool click_enabled; };
  struct Write {
    uint64_t frame;
    bool performance;
    uint32_t requested;
    int64_t result;
    native_alsa::PlaybackWrite observation;
  };
  struct Record {
    uint64_t sequence = 0, run = 0;
    std::optional<Beat> beat;
    Write write{};
  };
  explicit PlaybackTrace(std::FILE* file);
  void push(Record record);
  void drain();

  std::FILE* file_;
  uint64_t sequence_ = 0, dropped_ = 0;
  SpscQueue<Record, 1024> queue_;
  std::atomic<bool> accepting_{true}, done_{false};
  std::thread worker_;
};
}
