# A client restart never blanks Follow-up (invariant 213)

Paseo 0.19.0 web, harness daemon, fictional data.

## Blank time per surface (`blank-time.json`)

A trial starts the moment of the trigger; a surface on screen before counts as blank in every frame it is missing.
`d800` holds every outgoing Follow-up request 800 ms, as a busy host answers (live p50 is about 0.7 s).

| Trigger | Surface | main, d0 | main, d800 | fix, d0 | fix, d800 |
| --- | --- | --- | --- | --- | --- |
| Popstate (Back, Switcher's fallback) | header button | 247-321 ms | 140-234 ms | 146-235 ms | 148-216 ms |
| Popstate | pill | 317-321 ms | 966-1045 ms | 217-235 ms | 216-262 ms |
| Popstate | Home, sidebar view | 243 ms | 914-976 ms | 215 ms | 134 ms |
| Plugin reload | header button | 96-117 ms | 17-20 ms | 0 | 0 |
| Plugin reload | pill, panel, view tab | 96-181 ms | 737-830 ms | 0 | 0 |
| Plugin reload | Home, sidebar view | 87 ms | 770-840 ms | 0 | 0 |

What is left on a popstate (4-5 frames at any latency) is Paseo's own restart: its root tree remounts and the plugin's
bundle is evaluated again, during which no plugin draws anything. Follow-up draws every surface in the first frame its
new client renders.

## The check (`scripts/screenshots.mjs --only restart`)

Every Follow-up request is held on the page's socket from just before the restart, so only what the last client kept
can draw. `restart-main.json`: main's client, every case fails (the pill and Home stay out for the whole 3 s watch).
`restart-after.json`: this branch, every surface back within one frame of the new client drawing.

The renders are that held moment: `follow-up-restart-<scene>-<trigger>-<desktop|phone>-<light|dark>.png`, 1280×800 and
390×844.
