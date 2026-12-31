#pragma once

#include <cstddef>
#include <cstdint>

namespace rpb {

constexpr int kProtocolVersion = 1;
constexpr std::size_t kMinCommandIdLength = 16;
constexpr std::size_t kMaxCommandIdLength = 40;
constexpr std::size_t kMaxPayloadBytes = 384;
constexpr std::int64_t kMaxFutureSeconds = 120;
constexpr std::uint32_t kDefaultCommandTtlSeconds = 30;
// Exact command records are retained at least this long after their last
// update, independently of the command's exp field. This blocks a retry that
// refreshes exp while retaining the same id. Retention is finite.
constexpr std::uint32_t kCommandTombstoneRetentionSeconds = 300;

constexpr std::size_t kMaxJournalEntries = 24;

constexpr int kMaxAngleDeciDegrees = 1800;
constexpr int kAngleStepDeciDegrees = 5;
constexpr int kMinAngleSeparationDeciDegrees = 10;
constexpr std::uint16_t kMinTapHoldMs = 50;
constexpr std::uint16_t kMaxTapHoldMs = 2000;
constexpr std::uint16_t kMinLongHoldMs = 4000;
constexpr std::uint16_t kMaxLongHoldMs = 10000;
constexpr std::uint16_t kDefaultTapHoldMs = 200;
constexpr std::uint16_t kDefaultLongHoldMs = 6000;
constexpr int kDefaultRestDeciDegrees = 900;
constexpr int kDefaultPressDeciDegrees = 1100;

constexpr std::uint16_t kMinPwmEndpointUs = 500;
constexpr std::uint16_t kMaxPwmEndpointUs = 2500;
constexpr std::uint16_t kMinPwmSpanUs = 500;
constexpr std::uint16_t kDefaultPwmMinUs = 500;
constexpr std::uint16_t kDefaultPwmMaxUs = 2500;

}  // namespace rpb
