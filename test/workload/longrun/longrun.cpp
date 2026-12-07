//==============================================================
// Copyright (C) 2026 Intel Corporation
//
// SPDX-License-Identifier: MIT
// =============================================================

/*
 * A GPU workload that runs long enough to drive the extension's session controls
 * (pause / resume / stop) by hand while it is running.
 *
 * It does NOT control its own session, unlike vtune-lite's own
 * test/cpp_test/temporal/temporal.cpp: the whole point here is that the buttons in
 * the Running view do it from outside. So the only thing this prints for the tester
 * is a wall-clock line per second, which is what makes a paused window recognizable
 * in the trace afterwards: kernel activity exists only where the console log says
 * the run was resumed.
 *
 *   ./longrun [seconds=120] [kernel-ms=30] [size=2048]
 *
 * Build: ./build.sh  (see README.md)
 */

#include <sycl/sycl.hpp>

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <iostream>
#include <string>

#ifndef _WIN32
#include <unistd.h>
#endif /* _WIN32 */

using namespace sycl;

namespace {

/** Wall-clock seconds since `start`. */
double Elapsed(const std::chrono::steady_clock::time_point& start) {
  return std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
}

/** An argv value, or `fallback` when it is absent or not a positive number. */
unsigned Arg(int argc, char* argv[], int index, unsigned fallback) {
  if (argc <= index) {
    return fallback;
  }
  try {
    unsigned long value = std::stoul(argv[index]);
    return value > 0 ? static_cast<unsigned>(value) : fallback;
  } catch (...) {
    return fallback;
  }
}

/** One kernel: `inner` dependent FMAs per element, then wait for it. */
void Compute(queue& q, float* a, const float* b, size_t elements, int inner) {
  q.parallel_for(range<1>(elements), [=](id<1> i) {
     float x = a[i];
     const float y = b[i];
     for (int k = 0; k < inner; ++k) {
       x = x * y + static_cast<float>(k);
     }
     a[i] = x;
   }).wait();
}

}  // namespace

int main(int argc, char* argv[]) {
  const unsigned seconds = Arg(argc, argv, 1, 120);
  const unsigned kernel_ms = Arg(argc, argv, 2, 30);
  const unsigned size = Arg(argc, argv, 3, 2048);
  const size_t elements = static_cast<size_t>(size) * size;

  queue q{gpu_selector_v, {property::queue::in_order()}};
  // The session name vtune-lite put in the environment, so the tester can match this
  // process against the row in the Running view (and against `vtune-lite --pause <it>`
  // on a command line). Empty when the run was not started with --session.
  const char* session = std::getenv("VTUNE_LITE_Session");
#ifndef _WIN32
  const long pid = static_cast<long>(getpid());
#else  /* _WIN32 */
  const long pid = 0;
#endif /* _WIN32 */
  std::cout << "[longrun] pid " << pid << " session=" << (session ? session : "(none)")
            << " device=" << q.get_device().get_info<info::device::name>() << std::endl;

  float* a = malloc_device<float>(elements, q);
  float* b = malloc_device<float>(elements, q);
  if (a == nullptr || b == nullptr) {
    std::cerr << "[longrun] [ERROR] could not allocate " << (2 * elements * sizeof(float) >> 20)
              << " MiB on the device" << std::endl;
    return 1;
  }
  q.fill(a, 1.0f, elements).wait();
  q.fill(b, 2.0f, elements).wait();

  // One kernel per `kernel_ms`, not per fixed amount of arithmetic: on a fast GPU a
  // hard-coded inner count gave 20k kernels a second, which is a multi-million-slice
  // trace for a two-minute run and no way to see a pause window in it. So the inner
  // loop is calibrated against this device. Three rounds, not one: the first launch
  // also pays the JIT, and the per-launch overhead makes the scaling non-linear until
  // the kernel is long enough to dominate it.
  const double target = static_cast<double>(kernel_ms) / 1000.0;
  int inner = 64;
  for (int calibration = 0; calibration < 3; ++calibration) {
    const auto probe_start = std::chrono::steady_clock::now();
    Compute(q, a, b, elements, inner);
    const double took = Elapsed(probe_start);
    // Guard the ratio: a sub-microsecond measurement would otherwise scale the loop
    // into the billions and hang the device.
    const double ratio = took > 1e-6 ? target / took : 64.0;
    const double scaled = static_cast<double>(inner) * std::min(std::max(ratio, 0.01), 1024.0);
    inner = static_cast<int>(std::min(std::max(scaled, 1.0), 4.0e6));
  }
  std::cout << "[longrun] " << seconds << "s of " << size << "x" << size << " work, "
            << inner << " ops/element per kernel (~" << kernel_ms
            << " ms), one progress line per second" << std::endl;

  const auto start = std::chrono::steady_clock::now();
  double next_report = 1.0;
  unsigned long iterations = 0;
  while (Elapsed(start) < static_cast<double>(seconds)) {
    Compute(q, a, b, elements, inner);
    ++iterations;
    const double now = Elapsed(start);
    if (now >= next_report) {
      // Flushed every line: this is what a paused window is correlated against, and
      // the console log has to hold it even if the run is terminated mid-flight.
      std::cout << "[longrun] t=" << now << "s iter=" << iterations << std::endl;
      next_report = now + 1.0;
    }
  }

  std::cout << "[longrun] done after " << Elapsed(start) << "s, " << iterations << " iterations"
            << std::endl;
  free(a, q);
  free(b, q);
  return 0;
}
