# nagios webui

TypeScript source for the nav + search + dashboard SPA that `html/index.html`
loads (see `src/main.ts`). This directory is **not** packaged (it lives
outside `html/`, so the RPM's `html/[^cd]*` glob never sees it).

The build output is committed directly to `../html/js/nagios-app.js` rather
than built during `rpmbuild` -- this avoids adding Node/npm as a
BuildRequires. If you change anything under `src/`, rebuild and commit the
result:

```sh
npm install
npm run build      # writes ../html/js/nagios-app.js
npm run typecheck   # `tsc --noEmit`, also run by CI if configured
```

`update-version` edits `src/dashboard.ts` directly for version/date bumps;
re-run `npm run build` afterwards so the committed bundle picks up the change.

**Cache-busting**: `../html/index.html.in` references `stylesheets/
nagios-app.css?kuriyamaN` and `js/nagios-app.js?kuriyamaN` with a literal
query string (there's no build-time substitution for it). Bump `N` to the
`al2023-4.4.14-kuriyamaN` tag this commit is going into whenever either
file changes, so a browser/proxy that cached the previous release's copy
is forced to refetch -- a stale copy of either was once reported as an
earlier release's fix "not having taken effect."

## Known behavioral differences from upstream

Things a user coming from stock nagios-core's CGIs would notice are
different in this SPA. These are deliberate (or at least accepted)
choices, not bugs -- listed here so they don't get "fixed" back toward
upstream by accident, and so the reasoning survives past the commit that
introduced them.

- **Row-click selection + action bar on Hosts/Services**
  (`quickactions.ts`). Upstream's `status.cgi` list is read-only;
  acknowledging is done one object at a time from `extinfo.cgi`. Here
  clicking a row (anywhere but a link) selects it, and a bar fixed to the
  bottom of the window offers `Ack 1d` (default, Enter / `a`), `Ack 7d`,
  `Ack ∞`, `Re-check` (`r`, forced check; a host also re-checks all its
  services) and `Ack…` (own comment/options). Quick acks are sticky, do
  not notify, and use the comment `ok`. On the Services list the host
  name cell selects the host when it is DOWN/UNREACHABLE, or that host's
  listed problem services when it is UP (an ack on an UP host is
  silently ignored by nagios). Nothing is added to the table itself.
  Keyboard: `j`/`k` move a row cursor, `x` or Space toggles the cursor
  row, Shift+`X` acts like clicking its host cell (Services list), Esc
  clears the selection and then the cursor.
- **Acks can carry an expiry**, written into the ack comment as
  `[until 2026-11-28T14:00+09:00]`. Nagios itself never expires an ack;
  `contrib/check_ack_expiry` (installed as a plugin, run as an ordinary
  service check every few minutes) removes acks past that time. Without
  that service the marker is just text and the ack stays until recovery.
  DELAY_*_NOTIFICATION was not used for the timed case because its
  `next_notification` isn't kept in `retention.dat`, so a daemon
  reload/restart silently undoes it.
- **Commands commit directly, no confirmation page.** `commands.ts`
  submits to `cmd.cgi` with `cmd_mod=2` (commit) straight away, since the
  SPA already shows its own confirmation modal first. Upstream's normal
  links omit `cmd_mod`, so `cmd.cgi` always shows an intermediate
  "are you sure" page before committing.
- **Comment/author is always required** when acknowledging or scheduling
  downtime. Upstream's requirement for this depends on `cgi.cfg`
  (`force_authorized_for_*`-style settings aren't currently read); this
  fork always asks, erring safe rather than reading that config
  dynamically.
- **Downtime start/end time parsing assumes `cgi.cfg`'s `date_format` is
  unset** (`commands.ts`'s `formatUsDateTime`), i.e. the server default
  `DATE_FORMAT_US` (`MM-DD-YYYY HH:MM:SS`, see `cgi/cmd.c`'s
  `string_to_time()`). The JSON API doesn't expose the configured
  `date_format`, so a deployment that sets it to EURO/ISO8601/
  STRICT_ISO8601 will have downtime scheduling submit the wrong
  timestamp. `actions.ts`'s confirmation dialog spells out the assumed
  format so a mismatch is at least visible before submitting.
- **Last-check/timestamp columns use a fixed `YYYY-MM-DD HH:MM:SS`
  display format** (`format.ts`'s `formatTimestamp`) regardless of the
  server's `date_format` setting, for the same reason (not exposed via
  the JSON API). This is a display-only version of the same limitation,
  independent of the command-submission one above.
- **Scheduling Queue omits the "forced passive check" edge case.**
  Upstream's `extinfo.cgi?type=7` also lists a `should_be_scheduled ==
  FALSE` entry when it's a passive-only check that was manually
  force-rescheduled once. `schedulingqueue.ts` only shows
  `should_be_scheduled == TRUE` entries.
- **Process Info is read-only.** Upstream's `extinfo.cgi?type=0` also has
  shutdown/restart/enable-disable links for the running process;
  `processinfo.ts` only displays `programstatus` fields, since acting on
  those isn't something the JSON API's response shape is about (it *is*
  possible via `cmd.cgi`, just not implemented here yet).
