#pragma once

#include <cstddef>
#include <cstdint>

#include <Preferences.h>

#include "rpb/journal.h"
#include "rpb/settings.h"

namespace rpb_app {

enum class LoadStatus : std::uint8_t {
  Missing,
  Ok,
  Invalid,
};

class Storage {
 public:
  bool begin();
  LoadStatus loadSettings(rpb::Settings& settings);
  bool saveSettings(const rpb::Settings& settings);
  LoadStatus loadJournal(rpb::Journal& journal);
  bool saveJournal(const rpb::Journal& journal);

 private:
  Preferences preferences_;
  bool ready_ = false;
};

}  // namespace rpb_app
