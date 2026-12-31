#pragma once

#include <cstdint>

#include "rpb/constants.h"

namespace rpb {

enum class SettingsError : std::uint8_t {
  None,
  AngleRange,
  AngleStep,
  AngleSeparation,
  TapHoldRange,
  LongHoldRange,
  PwmRange,
  LongHoldUnsupported,
};

struct Settings {
  bool calibrated = false;
  std::uint32_t revision = 0;
  int restDeciDegrees = kDefaultRestDeciDegrees;
  int pressDeciDegrees = kDefaultPressDeciDegrees;
  std::uint16_t tapHoldMs = kDefaultTapHoldMs;
  std::uint16_t longHoldMs = kDefaultLongHoldMs;
  std::uint16_t pwmMinUs = kDefaultPwmMinUs;
  std::uint16_t pwmMaxUs = kDefaultPwmMaxUs;
};

struct SettingsUpdate {
  int restDeciDegrees = kDefaultRestDeciDegrees;
  int pressDeciDegrees = kDefaultPressDeciDegrees;
  std::uint16_t tapHoldMs = kDefaultTapHoldMs;
  bool hasLongHold = false;
  std::uint16_t longHoldMs = kDefaultLongHoldMs;
};

Settings defaultSettings();

// Validity of the stored motor geometry and timing values. This does not
// require calibrated == true, so an uncalibrated draft can be validated.
bool validateSettings(const Settings& settings, SettingsError* error = nullptr);
bool validateUpdate(const SettingsUpdate& update, bool forceOffEnabled,
                    SettingsError* error = nullptr);
bool applyUpdate(Settings& settings, const SettingsUpdate& update);

std::uint16_t angleToPulseUs(int deciDegrees, const Settings& settings);
const char* settingsErrorName(SettingsError error);

}  // namespace rpb

