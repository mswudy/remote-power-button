#pragma once

#include <cstdint>

#ifndef RPB_ENABLE_FORCE_OFF
#define RPB_ENABLE_FORCE_OFF 0
#endif

#ifndef RPB_FW_VERSION
#define RPB_FW_VERSION "0.1.1"
#endif

#if __has_include("secrets.h")
#include "secrets.h"
#define RPB_HAS_SECRETS 1
#else
#define RPB_HAS_SECRETS 0
// Empty compile-time stand-ins. The network path is disabled at runtime when
// no real secrets.h exists, but these macros still have to be names.
#define RPB_WIFI_SSID ""
#define RPB_WIFI_PASSWORD ""
#define RPB_DEVICE_ID ""
#define RPB_MQTT_URI ""
#define RPB_MQTT_USERNAME ""
#define RPB_MQTT_PASSWORD ""
static const char RPB_MQTT_CA_CERT[] = "";
#endif

namespace rpb_app {

constexpr std::uint8_t kServoGpio = 10;
constexpr std::uint8_t kServoPwmChannel = 0;
constexpr std::uint32_t kServoPwmFrequencyHz = 50;
// ESP32-C3 LEDC timers are limited to 14-bit duty resolution (soc_caps.h:
// SOC_LEDC_TIMER_BIT_WIDE_NUM = 14). 16-bit makes ledcSetup() fail, leaving
// the servo output permanently disabled. 14 bits at 50 Hz still resolves the
// pulse width to about 1.2 us, far finer than the servo's deadband.
constexpr std::uint8_t kServoPwmResolutionBits = 14;

constexpr std::uint32_t kMoveDurationMs = 280;
constexpr std::uint32_t kCooldownMs = 3000;
constexpr std::uint32_t kMinPreviewHoldMs = 50;
constexpr std::uint32_t kMaxPreviewHoldMs = 5000;

constexpr std::uint32_t kSerialBaud = 115200;
constexpr std::size_t kMaxSerialLine = 160;
constexpr std::uint32_t kWifiRetryIntervalMs = 15000;
constexpr std::uint32_t kMqttKeepAliveSeconds = 20;
constexpr std::uint32_t kMqttBufferBytes = 1024;
constexpr std::uint32_t kMinimumValidEpoch = 1700000000UL;

constexpr const char* kTopicRoot = "rpb/v1";

constexpr bool kForceOffEnabled = RPB_ENABLE_FORCE_OFF != 0;

#ifndef RPB_NTP_SERVER_1
#define RPB_NTP_SERVER_1 "pool.ntp.org"
#endif
#ifndef RPB_NTP_SERVER_2
#define RPB_NTP_SERVER_2 "ntp.aliyun.com"
#endif
#ifndef RPB_NTP_SERVER_3
#define RPB_NTP_SERVER_3 "time.google.com"
#endif

}  // namespace rpb_app
