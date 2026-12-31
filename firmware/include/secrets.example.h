#pragma once

// Copy this file to secrets.h and fill in real values. secrets.h is ignored by
// git and must never be committed, pasted into an issue, or included in logs.
//
// MQTT requirements:
//   - TLS listener (mqtts://HOST:8883), never plain mqtt://
//   - root CA certificate in PEM form, no "setInsecure" fallback exists
//   - clean-session MQTT 3.1.1 with last will + retained messages allowed
//
// The device username needs only:
//   subscribe  rpb/v1/<device-id>/cmd
//   subscribe  rpb/v1/<device-id>/config/set
//   publish    rpb/v1/<device-id>/state
//   publish    rpb/v1/<device-id>/config
//   publish    rpb/v1/<device-id>/event

#define RPB_WIFI_SSID "replace-with-wifi-ssid"
#define RPB_WIFI_PASSWORD "replace-with-wifi-password"

// Example: "desk-power-01" (letters, digits, '-' and '_'; 1..32 characters).
#define RPB_DEVICE_ID "replace-with-device-id"

// Example: "mqtts://your-broker.example.com:8883".
#define RPB_MQTT_URI "mqtts://your-broker.example.com:8883"
#define RPB_MQTT_USERNAME "replace-with-device-username"
#define RPB_MQTT_PASSWORD "replace-with-device-password"

// Paste the broker's PEM root CA certificate between the raw-string markers.
// Keep the BEGIN/END lines; do not replace the R"RPB( ... )RPB" delimiters.
static const char RPB_MQTT_CA_CERT[] = R"RPB(-----BEGIN CERTIFICATE-----
replace-with-the-broker-root-ca-certificate
-----END CERTIFICATE-----
)RPB";

// Optional: override the NTP servers, which are used before TLS and for
// command expiry checks. They are not MQTT servers.
// #define RPB_NTP_SERVER_1 "pool.ntp.org"
// #define RPB_NTP_SERVER_2 "ntp.aliyun.com"
// #define RPB_NTP_SERVER_3 "time.google.com"
