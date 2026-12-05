#ifndef SHOW_TOOLS_COMPILED_PROGRAM_H
#define SHOW_TOOLS_COMPILED_PROGRAM_H
#include "performance_engine.h"
#include "patch_engine.h"
#include "input_router.h"
#include <cmath>
#include <memory>

namespace compiled {
// The same crossing must choose the same sample in the block splitter and cue scheduler.
inline double boundary_frame(double frame) noexcept { return std::ceil(frame - 1e-7); }
struct VoiceInfo { bool ready = false, looping = false, muted = false; int status = PF_EMPTY, light = PF_OFF, pending = PF_NONE; double release_ms = 0, gain = 1; };
struct TuningSetup {
  uint32_t profile = 0, count = 0;
  int root = 0, scale = 0;
  double slots[13]{}, playback_gain = 1;
};
class Program {
 public:
  static std::unique_ptr<Program> create(const double* data, uint32_t fields, double rate, const patches::Rack& definition, uint32_t revision) noexcept;
  static std::unique_ptr<Program> create(const double* data, uint32_t fields, double rate, const patches::Rack* const* definitions, const uint32_t* revisions) noexcept;
  ~Program();
  bool prepare_effects(const patches::Rack& definition, uint32_t revision) noexcept;
  bool prepare_effects(const patches::Rack* const* definitions, const uint32_t* revisions) noexcept;
  int rotate(double value, double frame, double bpm) noexcept;
  void jiggle_thresholds(int travel, int reversal) noexcept;
  bool rotation_eligible() const noexcept;
  double rotation_remaining() const noexcept;
  int profile_activity(int profile) const noexcept;
  void observe(void* context, void (*notify)(void*, double)) noexcept { observer_context_ = context; observer_ = notify; }
  void cue_entries(void* context, void (*notify)(void*, double, double, int, int)) noexcept { cue_context_ = context; cue_entry_ = notify; }
  void publish_cue_entries(int end_bar) noexcept;
  void outcomes(void* context, void (*notify)(void*, double, int, int, int)) noexcept { outcome_context_ = context; outcome_ = notify; }
  void tempo_handler(void* context, int (*hit)(void*, int)) noexcept { tempo_context_ = context; tempo_hit_ = hit; }
  void tempo_changed(double frame, double old_bpm, double new_bpm) noexcept;
  void start(int start_bar, int count_in_beats, double frame, double bpm, int end_bar = 0, int preflight_step = -1) noexcept;
  int first_missing_preflight_step() const noexcept;
  int preflight_reference_midi() const noexcept { return preflight_reference_midi_; }
  bool reference_only() const noexcept { return preflight_count_ == 0 && preflight_reference_midi_ >= 0; }
  int preflight_bars(int step) const noexcept;
  bool preflight_ready(int step) const noexcept;
  int gesture_preflight_button(int step) const noexcept;
  int begin_gesture_preflight(double frame) noexcept;
  int commit_gesture_preflight(double frame) noexcept;
  const TuningSetup& tuning_setup() const noexcept { return tuning_setup_; }
  void stop(bool finish_printed = false) noexcept;
  uint64_t printed_tail_frames() const noexcept;
  void microphone_lost() noexcept;
  int press(int button, double frame, double bpm, bool microphone) noexcept;
  void release(int button) noexcept;
  int press_current(double frame, double bpm, bool microphone) noexcept;
  int press_rows(uint32_t rows, uint64_t owner, double frame, double bpm, bool microphone, uint64_t source = 0) noexcept;
  int release_input(uint64_t owner, uint64_t source, double frame, double bpm, bool microphone) noexcept;
  void cancel_input(uint64_t source) noexcept;
  void release_owner(uint64_t owner) noexcept;
  const performance_input::Binding* input_bindings() const noexcept { return input_bindings_; }
  void beat(int phase, int bar, int beat, int count_remaining, double frame, double bpm, bool live = true) noexcept;
  void relocate(int bar, double frame, double bpm, bool live, int beat = 1) noexcept;
  void shift_beat(int bar, int beat, double frame, double bpm, bool live) noexcept;
  void render(const float* input, float* left, float* right, float* live_left, float* live_right,
    uint32_t frames, double frame, double bpm, bool live, patches::Rack& default_rack, patches::Rack& backup_rack) noexcept;
  void set_channel(int button, double gain, bool muted) noexcept;
  VoiceInfo channel_info(int button, double bpm) const noexcept;
  bool prepare_tuning_bank(uint32_t profile, const double* slots, uint32_t count, uint32_t clip_frames,
    uint32_t stable_frames, double confidence, double tolerance_cents) noexcept;
  void process_tuning_bank(const float* input, uint32_t frames, bool eligible, double confidence, double pitch_midi, double target_midi, uint32_t step, bool retain_ready) noexcept;
  bool tuning_bank_configured() const noexcept { return note_capture_count_ > 0; }
  bool tuning_bank_ready(uint32_t step) const noexcept;
  bool lock_tuning_note(uint32_t step, double midi) noexcept;
  bool tuning_motion(double value, double frame, bool require_reversal) noexcept;
  void pause_tuning_bank() noexcept;
  void cancel_tuning_bank() noexcept { pause_tuning_bank(); note_capture_count_ = 0; }
  void discard_tuning_bank() noexcept;
  void tuning_bank_info(double* out) const noexcept;
  bool set_bend_parameters(double velocity_per_semitone, double stale_ms) noexcept;
  bool prepare_external_sample(uint32_t slot, const float* left, const float* right, uint32_t frames) noexcept;
  int trigger_external(uint32_t slot) noexcept;
  int audition_external(uint32_t slot) noexcept;
  void end_external_audition() noexcept;
  bool external_audition_active() const noexcept;
  patches::Stereo voice_monitor(int profile, patches::Stereo input) noexcept;
  bool has_external_samples() const noexcept { return external_count_ != 0; }
  int copy_take_audio(uint32_t take, uint32_t offset, uint32_t frames, float* stereo) const noexcept;
  void take_info(uint32_t take, double* out) const noexcept;
  int beats_per_bar() const noexcept { return beats_; }
  int bars() const noexcept { return bars_; }
  int end_bar() const noexcept { return end_; }
  bool in_tail(int bar) const noexcept { return tail_bar_ > 0 && bar == tail_bar_; }
  double initial_bpm() const noexcept { return bpm_; }
  int error() const noexcept { return error_; }
  void clear_error() noexcept { error_ = PF_OK; }
  bool has_capture() const noexcept;
  void discard_capture() noexcept;
  bool recording() const noexcept { return active_capture_.take >= 0; }
  bool recording_rows(uint32_t rows) const noexcept;
  bool cue_warning(int end_bar, uint32_t rows = 15) const noexcept;
  const double* table() const noexcept { return table_.get(); }
  uint32_t table_fields() const noexcept { return fields_; }
 private:
  struct Take;
  struct Cue;
  struct Member;
  struct PlaybackCue;
  struct FollowCue { double at = 0; int voice = 0, window = -1, member = -1, mode = PF_FOLLOW_SLICE; };
  struct Pending;
  struct Due;
  struct InstrumentNote { int button = 0; uint32_t slot = 0; double at = 0, tolerance = 0; bool played = false; };
  std::unique_ptr<InstrumentNote[]> notes_;
  int note_count_ = 0;
  struct NotePress { int slot = -1, after_button = -1, alternate_slot = -1; };
  NotePress note_press_[PF_CHANNELS];
  double note_press_begin_ = 0, note_press_end_ = 0;
  struct NoteMix { double gain = 1, begin = 0, end = 0; bool muted = false, has_takes = false; };
  NoteMix note_mix_[PF_CHANNELS];
  bool uses_note_mix(int button) const noexcept;
  int previous_note_button_ = -1;
  int preflight_takes_[PF_COMPILED_MAX_TAKES]{}, preflight_count_ = 0;
  int immediate_preflight_play_[PF_CHANNELS]{-1, -1, -1, -1};
  int preflight_reference_midi_ = -1, active_preflight_take_ = -1;
  double gesture_preflight_deadline_ = 0;
  TuningSetup tuning_setup_;
  InstrumentNote* due_note(int button) noexcept;
  int launch_external(uint32_t slot, bool audition = false, int note_button = -1) noexcept;
  struct ExternalWindow { uint32_t slot = 0; double begin = 0, end = 0; };
  struct ExternalSample { std::unique_ptr<patches::Stereo[]> pcm; uint32_t frames = 0, capacity = 0; double midi = -1; };
  struct ExternalPlayback { int slot = -1; uint32_t frame = 0; bool audition = false; int note_button = -1; };
  ExternalSample external_samples_[64];
  ExternalPlayback external_playback_[32];
  std::unique_ptr<ExternalWindow[]> external_windows_;
  int external_count_ = 0, last_external_note_ = -1;
  uint32_t note_capture_slots_[13]{}, note_capture_count_ = 0, note_capture_step_ = 0;
  uint32_t note_capture_profile_ = 0, note_capture_frames_ = 0, note_capture_filled_ = 0, note_capture_write_ = 0;
  uint32_t note_capture_stable_ = 0, note_capture_minimum_ = 0;
  double note_capture_confidence_ = .9, note_capture_tolerance_ = 35;
  bool note_capture_listening_ = false;
  std::unique_ptr<patches::Stereo[]> note_capture_scratch_;

  struct KnobCue {
    enum class State { waiting, scheduled, applied };
    int bar = 0, direction = 0;
    double at = 0;
    uint32_t voices = 0;
    enum class Execution { now, next_bar, guaranteed_next_bar };
    bool resume = false;
    Execution execution = Execution::now;
    State state = State::waiting;
  };
  std::unique_ptr<KnobCue[]> knob_cues_;
  int knob_count_ = 0, tail_bar_ = 0;
  bool tail_stops_backing_ = false;
  void apply_bar_actions(int bar) noexcept;
  void apply_knob_cue(KnobCue& cue) noexcept;
  void set_backing_voice(int voice, bool resume) noexcept;

  struct RotationWindow { double begin = 0, end = 0; };
  struct SelectionWindow { int selection = -1, take = -1; double begin = 0, end = 0, period = 0; int64_t start[2]{-1, -1}, cut[2]{-1, -1}, finish[2]{-1, -1}; std::unique_ptr<patches::Rack> initial[2], scan_initial[2]; bool automatic = false, overlap_final_eighth = false, wah_bend = false; double repeat_begin = -1; int64_t repeat_frame[2]{-1, -1}; uint32_t scan_begin[2]{}, sustain_period[2]{}; double quality[2]{}, coherent_cycle[2]{}; };
  struct CommitPlan { uint32_t period = 0; bool invalid_draft = false; };
  struct ActiveCapture { int take = -1, bank = -1; uint64_t generation = 0; };
  struct EdgeCapturePair {
    int button = -1, takes[2]{-1, -1}, arms[2]{-1, -1}, opening_play = -1;
    bool used = false;
    bool paired() const noexcept { return takes[1] >= 0; }
    int last_take() const noexcept { return takes[paired() ? 1 : 0]; }
  };
  struct EdgePlaybackPair { int button = -1, selections[2]{}, takes[2]{}, target_midi[2]{-1, -1}; int presses = 0; double at = 0; };
  struct CapturePitch;
  std::unique_ptr<CapturePitch> capture_pitch_;
  struct EdgeCapture { int pair = -1, step = 0; uint64_t source = 0, hold = 0; };
  EdgeCapturePair edge_capture_pairs_[PF_COMPILED_MAX_TAKES];
  std::unique_ptr<EdgePlaybackPair[]> edge_playback_pairs_;
  int edge_capture_count_ = 0, edge_playback_count_ = 0;
  EdgeCapture edge_capture_;
  int edge_press(int button, uint64_t owner, uint64_t source, double frame, bool microphone) noexcept;
  int arm_edge_capture(int pair, int step, uint64_t owner, uint64_t source, bool microphone) noexcept;
  void cancel_edge_capture() noexcept;
  int store_edge_capture(double frame) noexcept;
  void reset_edge_pairs() noexcept;
  double edge_deadline(const EdgeCapturePair& pair) const noexcept;
  Program() = default;
  int resolve(int button, double frame, double bpm) noexcept;
  int recoverable_playback(int button, double frame, double bpm) const noexcept;
  bool prior_capture_loop(const Cue& cue) const noexcept;
  bool restart_pickup(const Cue& arm) const noexcept;
  void reset_reachable_takes(bool count_in) noexcept;
  int press_buttons(uint32_t rows, uint64_t owner, double frame, double bpm, bool microphone, bool report_rows, uint64_t source) noexcept;
  double playback_target(const Cue& cue) const noexcept;
  bool one_shot_in_window(const Cue& cue, double at) const noexcept;
  int press_selected(int cue, double frame, double bpm, bool microphone, bool recovering) noexcept;
  bool reservation_available(int take, int button, int committing) const noexcept;
  int available_bank(int take) const noexcept;
  bool skips_missing_layer_commit(const Cue& cue) const noexcept;
  int preflight_commit(const Cue& cue, CommitPlan& plan) const noexcept;
  int preflight_start(const Cue& cue, const Cue* staged_commit, uint32_t staged_period, int& bank) const noexcept;
  void discard_invalid_draft(const Cue& cue) noexcept;
  int finish_capture(const Cue& cue, const CommitPlan& plan, bool starts_next) noexcept;
  int execute(int cue, double frame) noexcept;
  int begin_capture(const Cue& cue, int bank, double frame) noexcept;
  bool selections_overlap(int first, int second) const noexcept;
  bool selection_profiles_overlap(int first, int second) const noexcept;
  bool selection_profile(int selection, int profile) const noexcept;
  SelectionWindow* view_for(int selection, int take) const noexcept;
  bool layer_view_ready(int selection, int take, int bank) const noexcept;
  bool selection_ready(int selection, int voice) const noexcept;
  bool start_intro_loop(Take& take, const SelectionWindow& window, bool capture_handoff) noexcept;
  void observe_sustain(SelectionWindow& window) noexcept;
  void observe_windows(double frame) noexcept;
  bool select(int voice, int selection, bool automatic, int mode = PF_LOOP_MODE, bool retrigger = false, bool additive = false, bool resume_intro = false, bool layer_window_handoff = false, const Cue* launch = nullptr, int target_midi = -1) noexcept;
  int gate_press(int button, double frame, bool microphone) noexcept;
  void stop_selection(int selection, bool hard = false) noexcept;
  bool play_take(int take, double gain = 1) noexcept;
  void stop_voice(int voice, bool hard) noexcept;
  void switch_route(int voice, bool history_handed_off = false) noexcept;
  double position(double frame, double bpm) const noexcept;
  double frame_at(double position) const noexcept;
  void apply_pending(double frame, double bpm, bool live) noexcept;
  void reset_follow(double start) noexcept;
  void apply_follow(double frame, double position) noexcept;
  void play_follow(const FollowCue& cue, double elapsed) noexcept;
  double cue_frame(const Cue& cue, double bpm) const noexcept;
  void remember_cues(double frame, double bpm) noexcept;
  double loop_phase(const Take& take, int bank) const noexcept;
  bool follows_changed_tempo(const Take& take, int bank, double bpm) const noexcept;
  bool cue_in_pass(const Cue& cue) const noexcept;
  bool cue_on_current_bar(const Cue& cue) const noexcept;
  bool cue_visible(const Cue& cue, int end_bar) const noexcept;
  bool commit_period(int take, uint32_t& period) const noexcept;
  std::unique_ptr<double[]> table_;
  uint32_t fields_ = 0, prepared_revision_[PF_VOICE_PROFILES]{};
  std::unique_ptr<RotationWindow[]> rotation_windows_;
  std::unique_ptr<SelectionWindow[]> selection_windows_;
  int window_count_ = 0;
  int rotation_count_ = 0, monitor_route_ = PF_VOICE_PROFILES;
  double rotation_inactivity_ = .25, rotation_deadline_frame_ = -1;
  int minimum_travel_ = 4, minimum_reversal_ = 2, gesture_direction_ = 0, gesture_window_ = -1;
  bool tuning_turn_armed_ = false;
  double gesture_travel_ = 0, gesture_reversal_ = 0, gesture_bucket_end_ = -1;
  void clear_gesture() noexcept;
  bool meaningful_motion(double value, double frame) noexcept;
  bool handed_off_[PF_VOICE_PROFILES]{};
  std::unique_ptr<Take[]> takes_;
  std::unique_ptr<Cue[]> cues_;
  std::unique_ptr<Member[]> members_;
  std::unique_ptr<PlaybackCue[]> playback_;
  std::unique_ptr<Pending[]> pending_;
  std::unique_ptr<Due[]> due_;
  std::unique_ptr<patches::Rack> voices_[PF_VOICE_PROFILES], tails_[PF_VOICE_PROFILES];
  std::unique_ptr<patches::Effect> guitar_monitor_[PF_VOICE_PROFILES];
  bool detached_tail_[PF_VOICE_PROFILES]{};
  uint64_t tail_generation_[PF_VOICE_PROFILES]{}, capture_generation_ = 0;
  int take_count_ = 0, cue_count_ = 0, member_count_ = 0, playback_count_ = 0;
  std::unique_ptr<FollowCue[]> follow_;
  int follow_count_ = 0, follow_cursor_ = 0;
  int follow_before_start_[PF_CHANNELS]{-1, -1, -1, -1};
  int follow_active_[PF_CHANNELS]{-1, -1, -1, -1};

  int beats_ = 4, bars_ = 1, end_ = 1, start_ = 1, run_end_ = 1, phase_ = PF_IDLE, bar_ = 0;
  int cue_floor_ = 1;
  int binding_[PF_CHANNELS]{0, 1, 2, 3}, selection_[PF_CHANNELS]{-1, -1, -1, -1};
  int gated_[PF_CHANNELS]{-1, -1, -1, -1}, held_[PF_CHANNELS]{-1, -1, -1, -1};
  uint64_t input_owner_[PF_CHANNELS]{};
  performance_input::Binding input_bindings_[PF_INPUT_SWITCHES];
  bool button_down_[PF_CHANNELS]{};
  uint32_t mute_toggle_rows_ = 0;
  bool muted_[PF_CHANNELS]{}, suppressed_[PF_VOICE_PROFILES]{};
  double gain_[PF_CHANNELS]{1, 1, 1, 1};
  uint64_t drain_[PF_VOICE_PROFILES + 2]{};
  float filter_coefficient_ = 0, filter_ramp_ = 0;
  double rate_ = 0, bpm_ = 120, early_ = 0, late_ = 0, anchor_frame_ = 0, anchor_position_ = 0, query_position_ = 0, query_frame_ = 0;
  ActiveCapture active_capture_;
  bool captures_cancelled_ = false;
  int live_route_ = -1, error_ = PF_OK;
  double last_motion_frame_ = -1, motion_velocity_ = 0, bend_baseline_[PF_CHANNELS]{}, bend_velocity_per_semitone_ = 24, bend_stale_ms_ = 100;
  void* cue_context_ = nullptr;
  void (*cue_entry_)(void*, double, double, int, int) = nullptr;
  void* outcome_context_ = nullptr;
  void (*outcome_)(void*, double, int, int, int) = nullptr;
  void* tempo_context_ = nullptr;
  int (*tempo_hit_)(void*, int) = nullptr;
  void* observer_context_ = nullptr;
  void (*observer_)(void*, double) = nullptr;
};
}
#endif
