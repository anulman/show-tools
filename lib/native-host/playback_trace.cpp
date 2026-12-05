#include "playback_trace.h"
#include "performance_engine.h"
#include <chrono>
#include <cinttypes>
#include <fcntl.h>
#include <system_error>
#include <sys/stat.h>
#include <unistd.h>

namespace native_host {
namespace {
constexpr size_t max_file_bytes = 32 * 1024 * 1024;
constexpr size_t footer_bytes = 256;
constexpr unsigned file_slots = 4;
}

std::unique_ptr<PlaybackTrace> PlaybackTrace::open(const char* directory, const char* sink,
    double sample_rate, const std::array<uint8_t, 16>& host_epoch) {
  if (directory[0] != '/') return {};
  const int parent = ::open(directory, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (parent < 0) return {};
  struct stat info{};
  int fd = -1;
  if (fstat(parent, &info) == 0 && info.st_uid == geteuid() && !(info.st_mode & 077)) {
    for (unsigned slot = 1; slot <= file_slots; ++slot) {
      char name[32];
      std::snprintf(name, sizeof(name), "playback-%u.jsonl", slot);
      fd = openat(parent, name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
      if (fd >= 0 || errno != EEXIST) break;
    }
  }
  close(parent);
  if (fd < 0) return {};
  const auto close_file = [](std::FILE* file) { std::fclose(file); };
  std::unique_ptr<std::FILE, decltype(close_file)> file(fdopen(fd, "w"), close_file);
  if (!file) {
    close(fd);
    return {};
  }
  char epoch[33] = {};
  for (size_t i = 0; i < host_epoch.size(); ++i)
    std::snprintf(epoch + i * 2, 3, "%02x", unsigned(host_epoch[i]));
  if (std::fprintf(file.get(), "{\"type\":\"header\",\"version\":1,\"sink\":\"%s\",\"sample_rate\":%.17g,\"host_epoch\":\"%s\"}\n",
                   sink, sample_rate, epoch) < 0 || std::fflush(file.get()) != 0) return {};
  try {
    auto trace = std::unique_ptr<PlaybackTrace>(new PlaybackTrace(file.get()));
    file.release();
    return trace;
  } catch (const std::system_error&) {
    return {};
  }
}

PlaybackTrace::PlaybackTrace(std::FILE* file) : file_(file), worker_(&PlaybackTrace::drain, this) {}
PlaybackTrace::~PlaybackTrace() {
  done_.store(true, std::memory_order_release);
  worker_.join();
  std::fclose(file_);
}

void PlaybackTrace::push(Record record) {
  record.sequence = ++sequence_;
  if (!queue_.push(record)) ++dropped_;
}

void PlaybackTrace::beat(uint64_t run, const double* event) {
  push({0, run, Beat{event[PF_EVENT_STATE + PF_CLOCK_BEAT_ID], event[PF_EVENT_FRAME],
      event[PF_EVENT_CLOCK_EPOCH], event[PF_EVENT_STATE + PF_CLICK_ENABLED] != 0}, {}});
}

void PlaybackTrace::write(uint64_t run, uint64_t frame, bool performance, uint32_t requested,
                          int64_t result, const native_alsa::PlaybackWrite& observation) {
  push({0, run, {}, {frame, performance, requested, result, observation}});
}

void PlaybackTrace::drain() {
  size_t bytes = size_t(std::ftell(file_));
  bool at_limit = false;
  uint64_t last_sequence = 0;
  for (;;) {
    const bool done = done_.load(std::memory_order_acquire);
    Record record;
    while (queue_.pop(record)) {
      char line[512];
      int length;
      if (record.beat) {
        const auto& b = *record.beat;
        length = std::snprintf(line, sizeof(line),
            "{\"type\":\"beat\",\"sequence\":%" PRIu64 ",\"run\":%" PRIu64
            ",\"frame\":%.17g,\"beat\":%.17g,\"clock_epoch\":%.17g,\"click_enabled\":%s}\n",
            record.sequence, record.run, b.frame, b.id, b.clock_epoch, b.click_enabled ? "true" : "false");
      } else {
        const auto& w = record.write;
        const auto& offered = w.observation.right_offered;
        const auto& accepted = w.observation.right_accepted;
        char recovery[32] = "null";
        if (w.observation.recovery)
          std::snprintf(recovery, sizeof(recovery), "%d", *w.observation.recovery);
        length = std::snprintf(line, sizeof(line),
            "{\"type\":\"write\",\"sequence\":%" PRIu64 ",\"run\":%" PRIu64 ",\"frame\":%" PRIu64
            ",\"performance\":%s,\"requested\":%u,\"raw_result\":%ld,\"result\":%" PRId64
            ",\"recovery\":%s,\"right_offered\":{\"peak\":%.17g,\"nonzero\":%u,\"nonfinite\":%u},"
            "\"right_accepted\":{\"peak\":%.17g,\"nonzero\":%u,\"nonfinite\":%u}}\n",
            record.sequence, record.run, w.frame, w.performance ? "true" : "false", w.requested,
            w.observation.raw_result, w.result, recovery, offered.peak, offered.nonzero,
            offered.nonfinite, accepted.peak, accepted.nonzero, accepted.nonfinite);
      }
      if (length < 0 || size_t(length) >= sizeof(line)) {
        accepting_.store(false, std::memory_order_relaxed);
        return;
      }
      if (bytes + size_t(length) > max_file_bytes - footer_bytes) {
        at_limit = true;
        break;
      }
      if (std::fwrite(line, 1, size_t(length), file_) != size_t(length)) {
        accepting_.store(false, std::memory_order_relaxed);
        return;
      }
      bytes += size_t(length);
      last_sequence = record.sequence;
    }
    if (done || at_limit) {
      accepting_.store(false, std::memory_order_relaxed);
      std::fprintf(file_, "{\"type\":\"end\",\"reason\":\"%s\",\"last_sequence\":%" PRIu64,
                   at_limit ? "size_limit" : "closed", last_sequence);
      if (done) std::fprintf(file_, ",\"dropped\":%" PRIu64, dropped_);
      std::fputs("}\n", file_);
      std::fflush(file_);
      return;
    }
    if (std::fflush(file_) != 0) {
      accepting_.store(false, std::memory_order_relaxed);
      return;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
}
}
