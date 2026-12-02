// Host test: g++ -std=c++17 -I lib/outbox test/test_outbox/test_outbox.cpp -o /tmp/t && /tmp/t
#undef NDEBUG
#include <assert.h>
#include <string.h>

#include "outbox.h"

using namespace bb;

int main() {
  static Outbox o;
  char buf[160];
  assert(o.empty());

  o.push("t/1", "{\"seq\":1}", 1000);
  o.push("t/2", "{\"seq\":2}", 5000);
  o.frontJson(buf, sizeof buf, 1500);           // sent at once: unchanged
  assert(!strcmp(buf, "{\"seq\":1}"));
  o.frontJson(buf, sizeof buf, 61000);          // waited 60 s
  assert(!strcmp(buf, "{\"seq\":1,\"delay_ms\":60000}"));
  o.pop();
  assert(!strcmp(o.front().topic, "t/2") && o.size() == 1);   // FIFO
  o.pop();
  o.pop();                                      // pop on empty is harmless
  assert(o.empty());

  for (int i = 0; i < 30; i++) {                // overflow keeps the newest
    snprintf(buf, sizeof buf, "{\"seq\":%d}", i);
    o.push("t", buf, i);
  }
  assert(o.size() == Outbox::SIZE && o.drops() == 30 - Outbox::SIZE);
  o.frontJson(buf, sizeof buf, 30);
  assert(!strcmp(buf, "{\"seq\":6}"));

  Outbox w;                                     // millis() wrap-around
  w.push("t", "{\"seq\":1}", 0xFFFFFFFFu - 999);
  w.frontJson(buf, sizeof buf, 1000);
  assert(!strcmp(buf, "{\"seq\":1,\"delay_ms\":2000}"));
  puts("outbox.h: all tests passed");
}
