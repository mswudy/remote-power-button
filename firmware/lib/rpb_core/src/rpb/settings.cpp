#include "rpb/settings.h"

#include <cstdlib>

namespace rpb {
namespace {

bool validateAngles(int rest, int press, SettingsError* error) {
  if (rest < 0 || rest > kMaxAngleDeciDegrees || press < 0 ||
      press > kMaxAngleDeciDegrees) {
    if (error != nullptr) *error = SettingsError::AngleRange;
    return false;
  }
  if (rest % kAngleStepDeciDegrees != 0 || press % kAngleStepDeciDegrees != 0) {
    if (error != nullptr) *error = SettingsError::AngleStep;
    return false;
  }
  if (std::abs(rest - press) < kMinAngleSeparationDeciDegrees) {
    if (error != nullptr) *error = SettingsError::AngleSeparation;
    return false;
  }
  return true;
}

bool validatePwm(std::uint16_t minUs, std::uint16_t maxUs,
                 SettingsError* error) {
  if (minUs < kMinPwmEndpointUs || maxUs > kMaxPwmEndpointUs || maxUs <= minUs ||
      static_cast<std::uint16_t>(maxUs - minUs) < kMinPwmSpanUs) {
    if (error != nullptr) *error = SettingsError::PwmRange;
    return false;
  }
  return true;
}

}  // namespace

Settings defaultSettings() { return Settings{}; }

bool validateSettings(const Settings& s, SettingsError* error) {
  if (!validateAngles(s.restDeciDegrees, s.pressDeciDegrees, error)) return false;
  if (s.tapHoldMs < kMinTapHoldMs || s.tapHoldMs > kMaxTapHoldMs) {
    if (error != nullptr) *error = SettingsError::TapHoldRange;
    return false;
  }
  if (s.longHoldMs < kMinLongHoldMs || s.longHoldMs > kMaxLongHoldMs) {
    if (error != nullptr) *error = SettingsError::LongHoldRange;
    return false;
  }
  if (!validatePwm(s.pwmMinUs, s.pwmMaxUs, error)) return false;
  if (error != nullptr) *error = SettingsError::None;
  return true;
}

bool validateUpdate(const SettingsUpdate& update, bool forceOffEnabled,
                    SettingsError* error) {
  if (!validateAngles(update.restDeciDegrees, update.pressDeciDegrees, error)) {
    return false;
  }
  if (update.tapHoldMs < kMinTapHoldMs || update.tapHoldMs > kMaxTapHoldMs) {
    if (error != nullptr) *error = SettingsError::TapHoldRange;
    return false;
  }
  if (update.hasLongHold) {
    if (!forceOffEnabled) {
      if (error != nullptr) *error = SettingsError::LongHoldUnsupported;
      return false;
    }
    if (update.longHoldMs < kMinLongHoldMs ||
        update.longHoldMs > kMaxLongHoldMs) {
      if (error != nullptr) *error = SettingsError::LongHoldRange;
      return false;
    }
  }
  if (error != nullptr) *error = SettingsError::None;
  return true;
}

bool applyUpdate(Settings& settings, const SettingsUpdate& update) {
  SettingsError error = SettingsError::None;
  if (!validateUpdate(update, true, &error) &&
      error != SettingsError::LongHoldUnsupported) {
    return false;
  }
  settings.restDeciDegrees = update.restDeciDegrees;
  settings.pressDeciDegrees = update.pressDeciDegrees;
  settings.tapHoldMs = update.tapHoldMs;
  if (update.hasLongHold) settings.longHoldMs = update.longHoldMs;
  return true;
}

std::uint16_t angleToPulseUs(int deciDegrees, const Settings& settings) {
  if (deciDegrees < 0) deciDegrees = 0;
  if (deciDegrees > kMaxAngleDeciDegrees) deciDegrees = kMaxAngleDeciDegrees;
  const long span =
      static_cast<long>(settings.pwmMaxUs) - static_cast<long>(settings.pwmMinUs);
  const long offset = static_cast<long>(deciDegrees) * span;
  const long rounded = (offset + kMaxAngleDeciDegrees / 2) / kMaxAngleDeciDegrees;
  return static_cast<std::uint16_t>(settings.pwmMinUs + rounded);
}

const char* settingsErrorName(SettingsError error) {
  switch (error) {
    case SettingsError::None:
      return "none";
    case SettingsError::AngleRange:
      return "angle_range";
    case SettingsError::AngleStep:
      return "angle_step";
    case SettingsError::AngleSeparation:
      return "angle_separation";
    case SettingsError::TapHoldRange:
      return "tap_hold_range";
    case SettingsError::LongHoldRange:
      return "long_hold_range";
    case SettingsError::PwmRange:
      return "pwm_range";
    case SettingsError::LongHoldUnsupported:
      return "long_hold_unsupported";
  }
  return "unknown";
}

}  // namespace rpb

