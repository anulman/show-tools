#ifndef SHOW_TOOLS_DRUNK_GIRLS_ROCK_GUITAR_H
#define SHOW_TOOLS_DRUNK_GIRLS_ROCK_GUITAR_H
#include "patch_engine.h"

namespace patches {
inline constexpr float rock_guitar_phrase_gain = .0625f;
enum class RockGuitarArticulation { phrase, held_note };
std::unique_ptr<Effect> make_drunk_girls_rock_guitar(double sample_rate, RockGuitarArticulation articulation) noexcept;
}
#endif
