#include "servo_pwm.h"

#include <Arduino.h>

namespace rpb_app {
namespace {

constexpr std::uint16_t kSafeMinPulseUs = 400;
constexpr std::uint16_t kSafeMaxPulseUs = 2600;

}  // namespace

bool ServoPwm::setup(std::uint8_t pin, std::uint32_t frequencyHz,
                     std::uint8_t resolutionBits, std::uint8_t channel) {
  pin_ = pin;
  channel_ = channel;
  frequencyHz_ = frequencyHz;
  resolutionBits_ = resolutionBits;
  // Arduino-ESP32 2.0.17 (espressif32 6.12.0) uses the channel based API.
  const std::uint32_t actual =
      ledcSetup(channel_, frequencyHz_, resolutionBits_);
  ready_ = actual > 0;
  return ready_;
}

std::uint32_t ServoPwm::dutyForPulseUs(std::uint16_t pulseUs) const {
  const std::uint32_t periodUs = 1000000UL / frequencyHz_;
  const std::uint64_t maxDuty =
      static_cast<std::uint64_t>(1) << resolutionBits_;
  return static_cast<std::uint32_t>(
      (static_cast<std::uint64_t>(pulseUs) * maxDuty + periodUs / 2) /
      periodUs);
}

void ServoPwm::enable(std::uint16_t pulseUs) {
  if (!ready_) return;
  if (pulseUs < kSafeMinPulseUs) pulseUs = kSafeMinPulseUs;
  if (pulseUs > kSafeMaxPulseUs) pulseUs = kSafeMaxPulseUs;
  if (!enabled_) {
    ledcAttachPin(pin_, channel_);
    enabled_ = true;
  }
  writePulseUs(pulseUs);
}

void ServoPwm::disable() {
  if (!ready_) return;
  ledcWrite(channel_, 0);
  if (enabled_) ledcDetachPin(pin_);
  enabled_ = false;
  currentPulseUs_ = 0;
}

void ServoPwm::writePulseUs(std::uint16_t pulseUs) {
  if (!ready_ || !enabled_) return;
  if (pulseUs < kSafeMinPulseUs) pulseUs = kSafeMinPulseUs;
  if (pulseUs > kSafeMaxPulseUs) pulseUs = kSafeMaxPulseUs;
  if (pulseUs == currentPulseUs_) return;
  currentPulseUs_ = pulseUs;
  ledcWrite(channel_, dutyForPulseUs(pulseUs));
}

}  // namespace rpb_app

