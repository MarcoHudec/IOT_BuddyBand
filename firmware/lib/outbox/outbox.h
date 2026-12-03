// Small FIFO for alarms the teacher band could not publish yet (Wi-Fi / MQTT down).
// The band gets its BLE ACK at once (the teacher heard the alarm, the piezo sounds);
// this buffer makes sure the Pi and the cloud still get it later (architecture.md D11).
// RAM only. Header-only, Arduino-free, host-tested in firmware/test/test_outbox.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

namespace bb {

class Outbox {
 public:
  static constexpr size_t SIZE = 24;
  struct Item { char topic[48]; char json[128]; uint32_t at; };

  // `json` must be an object "{...}". When full, the oldest entry is dropped.
  void push(const char* topic, const char* json, uint32_t now) {
    if (n_ == SIZE) { pop(); drops_++; }
    Item& it = q_[(head_ + n_) % SIZE];
    snprintf(it.topic, sizeof it.topic, "%s", topic);
    snprintf(it.json, sizeof it.json, "%s", json);
    it.at = now;
    n_++;
  }

  bool empty() const { return n_ == 0; }
  const Item& front() const { return q_[head_]; }
  void pop() { if (n_) { head_ = (head_ + 1) % SIZE; n_--; } }

  // Oldest entry as JSON. If it waited for 1 s or more, "delay_ms" is added, so that
  // receivers can calculate when the alarm really happened (the band has no clock).
  void frontJson(char* out, size_t size, uint32_t now) const {
    const Item& it = front();
    uint32_t delay = now - it.at;
    size_t len = 0;
    while (it.json[len]) len++;
    if (delay < 1000 || len == 0) snprintf(out, size, "%s", it.json);
    else snprintf(out, size, "%.*s,\"delay_ms\":%lu}", static_cast<int>(len - 1), it.json,
                  static_cast<unsigned long>(delay));
  }

  size_t   size() const { return n_; }
  uint32_t drops() const { return drops_; }

 private:
  Item     q_[SIZE];
  size_t   head_ = 0, n_ = 0;
  uint32_t drops_ = 0;
};

}  // namespace bb
