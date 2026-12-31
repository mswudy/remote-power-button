#pragma once

#include <cstdint>

namespace rpb_app {

// Minimal 50 Hz servo output built directly on the ESP32 LEDC peripheral.
// It deliberately exposes pulse widths, not a third-party Servo library.
class ServoPwm {
 public:
  bool setup(std::uint8_t pin, std::uint32_t frequencyHz,
             std::uint8_t resolutionBits, std::uint8_t channel);
  void enable(std::uint16_t pulseUs);
  void disable();
  void writePulseUs(std::uint16_t pulseUs);

  bool isEnabled() const { return enabled_; }
  bool isReady() const { return ready_; }
  std::uint16_t currentPulseUs() const { return currentPulseUs_; }

 private:
  std::uint32_t dutyForPulseUs(std::uint16_t pulseUs) const;

  std::uint8_t pin_ = 0;
  std::uint8_t channel_ = 0;
  std::uint8_t resolutionBits_ = 0;
  std::uint32_t frequencyHz_ = 0;
  std::uint16_t currentPulseUs_ = 0;
  bool ready_ = false;
  bool enabled_ = false;
};

}  // namespace rpb_app
