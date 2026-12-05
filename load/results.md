# Result lookup load test

Run: 2026-12-05T04:54:19.377Z | target http://localhost:3005 | 3000 distinct candidates | 8s per step | local

| scenario | connections | req/s | p50 ms | p99 ms | max ms | errors | requests |
|---|---:|---:|---:|---:|---:|---:|---:|
| normal | 10 | 352 | 20 | 132 | 271 | 0 | 2812 |
| normal | 50 | 2758 | 12 | 75 | 454 | 0 | 22058 |
| normal | 100 | 3496 | 23 | 99 | 134 | 0 | 27969 |
| normal | 200 | 3430 | 47 | 180 | 1249 | 0 | 27432 |
| normal | 400 | 4200 | 77 | 192 | 5419 | 0 | 33599 |
| scoring + results-worker stopped | 100 | 4732 | 18 | 52 | 88 | 0 | 37852 |
