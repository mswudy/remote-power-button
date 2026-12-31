#include <Arduino.h>

#include "app.h"

namespace {
rpb_app::App app;
}

void setup() { app.begin(); }

void loop() { app.loop(); }

