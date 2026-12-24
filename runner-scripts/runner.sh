#!/usr/bin/env bash
# charness runners — the script that runs ON a runner (never on the main box).
#
# `charness runners` (its job commands) uploads this file to <workDir>/bin/runner-<sha8>.sh and calls it over ssh. Every subcommand takes
# the runner's work dir first:   runner.sh <subcommand> <workDir> [arguments…]
# Pueue is reached through PUEUE_BIN / PUEUE_CONFIG (both optional), set by the caller on every call.
#
# A PAIRED runner (`charness-runner`, src/runnerUtility) keeps its work dir as <state>/work in its own state folder; `probe` reads three
# files there and reports them — nothing else in this script knows about pairing. A hand-made runner has none of them:
#   <state>/paused          exists → paused=yes (written by `charness-runner pause`; the main box never sends a job to a paused runner)
#   <state>/service         one word: user-service | system-service (no file = run by hand: service=foreground)
#   <state>/ios-check.json  the runner's iOS Simulator boot check (one JSON line): "status": "pass"|"fail"|"skipped" and "reason": "…"|null; a pass also names the "deviceTypeId" and "runtimeId" it booted; a fail is retried by itself (runnerUtility/iosCheck.ts)
#                           (what a job's own Simulator device is made of)
#   <state>/gui/            the login session's agent of an always-on Mac (service=system-service): agent.json is its heartbeat, requests/<id>/ the steps
#                           it runs for a job that needs iOS (`needs-ios` in the job folder) — see «the login session» below
# <state> counts only when it holds config.json and keys/ (a work dir that merely is called «work» is not one).
#
# bash 3.2-compatible on purpose (the stock bash of macOS): no associative arrays, no `wait -n`, no `mapfile`, no
# `timeout(1)`, no `read -t` (its timeout status differs between 3.2 and 4+), no GNU-only flags. Time limits are done by background watchdogs.
#
# Subcommands (the contract is in src/remoteRun/README.md):
#   probe        key=value lines: OS, CPU, RAM, disk, jobs, capabilities (paused / service / iOS boot check of a paired runner); `probe <work> prune`: a view of the runners that may start the background prune of a short disk
#   prepare      layout for a job, Pueue daemon + groups, prune (`prepare <work> <slug> <job> <groups> [<project-key> <install-key>]`: the repository and the install key of the job, so that the prune keeps the copy the job's first run is seeded from)
#   apply-groups Pueue daemon + groups only (`apply-groups <work> <name=parallel,…>`): a changed «jobs at once» takes effect now, not at the next job's prepare
#   lease        add the job to Pueue, stream its log, kill it when the caller's heartbeat stops (foreground run)
#   submit       add the job to Pueue and return (--bg)
#   job          the Pueue task itself: lock → apply the staged tree → deps → command → result files
#   follow       stream a job's log until it ends (logs -f)
#   wait         block until the job ends
#   result       key=value facts of a job (exit code, phase, markers)
#   meta         the job's meta.json
#   tail         the last N lines of a job's log
#   kill         stop a job: SIGTERM, SIGKILL after 10 s
#   exec         one-off command in the project's copy, leased like a foreground job
#   workdir      the work dir as an absolute path
#   pueue        run Pueue itself with the configured binary and config
#   jobs         the meta.json of every job of a project (or of all), as a JSON array
#   prune        remove old jobs, stale stage dirs, project copies unused for days, and — while the disk is short of free space — the least recently used ones
#   clean        remove ONE project copy on request (`clean <work> <slug>`): refused while a job of it runs or waits, an exec runs in it, a job is being submitted, or a job ended lately whose results nobody fetched; says what it freed
#   simctl-cleanup  `xcrun simctl delete unavailable` on a Mac, bounded; started detached by the probe of a view of the runners at most once a day, never called by hand
#   fetched      mark a finished job's results as fetched (`fetched <work> - <job>`): `wait`, `fetch` and a foreground run say so once they have the files, and `clean` then does not keep the copy for them
#   measure-copies  write down how big each project copy is (p/<slug>/size-kb); the probe of a view of the runners starts it detached, and `prepare` when the disk is short; it is never called by hand
#   ios-device   `ios-device <work> <slug> <job>`: a job's own Simulator device (create or reuse `charness-<slug>`, pin it for the job, boot it); run BY the job as a step, never called by hand
#   ios-device-shutdown  `ios-device-shutdown <work> <slug> <udid>`: shut that device down (the step at the end of a job); never called by hand
#   settle-queue  `settle-queue <work>`: the scheduling safety net (`enqueue_idle_stashed`: end the jobs Pueue lost, enqueue a stashed job whose predecessor died); started detached by every `probe`, so that the probe's answer never waits for a scheduling lock or for Pueue; never called by hand
#   sweep-tmpdirs  the sweep of idle project copies: remove the files of their TMPDIRs (`<work>/t/<n>`) that were not modified for tmpdir_keep_days, and the Xcode build data (`ios/build`) of the copies nobody used for build_data_keep_hours; `prepare` starts it detached at most every tmpdir_sweep_interval_hours; never called by hand
#   sync-tree    the apply step alone (tests)

# The script's own tools (sort, sed, grep) run in the C locale: byte-wise and the same everywhere. The user's commands do NOT — see job_locale.
LC_ALL=C
export LC_ALL
set -u

# ─────────────────────────── constants ───────────────────────────

kill_grace_sec=10
# After a SIGKILL of a step's group the script looks this many times (0.2 s apart) for a member that is still there before it goes on.
kill_settle_polls=10
pueue_start_wait_sec=8
default_timeout_sec=10800
job_keep_days=3
# A project copy nobody has used for this many days is removed (the runner's config can say another number: REMOTE_RUN_COPY_MAX_IDLE_DAYS).
copy_keep_days=3
stage_keep_days=1
# The free space the work dir's disk should keep: the smaller of this many GiB and this percent of the disk (REMOTE_RUN_MIN_FREE_GB replaces both; 0 = no target).
min_free_cap_gb=60
min_free_percent=15
kib_per_gib=1048576
minutes_per_day=1440
# A job without an exit file and without a task is a submit that is still sending its files: its project copy is in use while its job folder or anything in its
# stage folder was touched this recently (a first upload of a big project goes quiet in the job folder for as long as it takes, but not in the stage folder).
pending_submit_grace_min=30
# The result files of a job that ended this recently are still on their way to whoever submitted it (`wait`, `fetch`): the copy that holds them is in use.
result_keep_min=60
# `prune` runs one at a time per work dir: the lock of the copy-removal step (tmp/prune.lock) is believed while its holder lives and the lock is younger than this.
prune_lock_max_age_min=120
# The age (minutes) after which `check_lock_is_stale` calls a lock stale although its holder lives (a pid can be given to anything); 0 = no limit, as for a project's lock, which a job of any length holds.
# The prune lock sets its own for the length of its calls.
lock_max_age_min=0
# A prune that finds another one at its copy-removal step waits for it this long, looking every prune_poll_sec (then goes on: it never hangs on one).
prune_wait_sec=600
prune_poll_sec=1
# A removal that freed less than this although the copy was measured bigger says the disk's free figure is not following (APFS snapshots, purgeable space): removing more copies would
# empty the runner for nothing, so the prune stops...
no_progress_freed_kb=1048576
# ...but only after this many such removals in a row did that (a copy too small to judge, or never measured, between them is not counted either way): a job writing to the same disk meanwhile can eat the space one removal freed.
no_progress_stop_after=2
# The refusal of a submit names this many of the biggest copies.
refusal_copy_count=3
# `prepare` ends with this exit code when the disk is still short of free space after the prune (28 is ENOSPC); src/remoteRun/pruneReport.ts has the same number.
low_disk_exit_code=28
# Set by the free-space prune (prune_copies_for_space) for the refusal that may follow it, and by the last removal for its report.
prune_stopped_without_gain=0
last_freed_kb=
# Set by probe_slow: 1 only when the probe has just said `cap_ios=yes` AND the simctl step answered. Nothing is deleted among the simulators otherwise — and never on an always-on Mac (see `start_simctl_cleanup_if_due`).
probe_may_clean_simulators=0
# `xcrun simctl delete unavailable` (the simulators of runtimes that are gone) is tried at most this often, and given this long; the look at the runtimes before it is given simctl_list_sec.
simctl_cleanup_interval_hours=24
simctl_cleanup_sec=120
simctl_list_sec=30
# 1 = the caller is a `clean`: a job that ended lately whose results were fetched (the `fetched` mark in its folder) does not keep the copy (the prune does not know that: it keeps it result_keep_min).
clean_ignores_fetched=0
# Set by check_copy_dir_is_busy when it says «in use»: why (lock | exec | running | queued | submitting | results) and which job (`-` when none).
copy_busy_kind=
copy_busy_job=-
drain_interval_sec=0.2
probe_step_sec=4
exit_file_wait_sec=5
task_id_wait_sec=5
heartbeat_poll_sec=1
# How long a job waiting for its project's lock sleeps between two attempts (a test shortens it to race many waiters quickly).
lock_poll_sec=1
# A failed dependencies step names this many of its first error lines (and of its build log's) — few enough that `wait`'s last 50 lines hold them all.
failed_step_error_lines=8
# The login session's agent (`charness-runner gui-agent`) beats every 5 s; one that has not for this long is gone (or the session is).
gui_agent_stale_sec=20
# What makes a line of a tool's output an error line.
error_line_pattern='error|fatal|fail|exception|cannot|couldn|not found|no such|denied'
# Jobs of different projects run side by side, so what they would share without knowing is given out per PROJECT COPY: each copy gets, once, a number k from 0 to max_copy_indexes - 1 (`p/<slug>/index`) and from it
# a block of port_block_size ports from port_base_start + k * port_block_size (below Linux's ephemeral range, 32768+, and macOS's, 49152+), its own TMPDIR (`<work>/t/<k>`, short on purpose: macOS caps a
# unix-socket path at 104 bytes) and — for a job that needs iOS — its own Simulator device. The numbers are handed out under `tmp/index.lock` (a short hold; one that cannot be had in index_lock_wait_sec is
# said and the job runs without the three).
max_copy_indexes=100
# The system sweeps its own TMPDIR (macOS the files not touched for 3 days, a Linux tmpfs on reboot); the TMPDIR of a project copy it does not. Metro's and Jest's caches and every tool's leftovers land there, so the files of
# it that were not modified for tmpdir_keep_days go while no job of the copy runs (`sweep_idle_tmpdirs`), looked at every tmpdir_sweep_interval_hours at most.
tmpdir_keep_days=3
tmpdir_sweep_interval_hours=6
# A project copy nobody has used for this many hours loses the Xcode build data inside it (`trim_idle_build_data`; it rides the sweep above): the next iOS job of that copy builds from scratch instead of incrementally, and the disk is
# what an iOS build leaves — ~8.5 GB per app — back. The walk for it goes down to build_data_find_depth.
build_data_keep_hours=24
build_data_find_depth=5
# The folder of an `ios/build` that stays: the codegen pods' sources `pod install` writes there are part of the native project, not derived data (see `list_build_data_folders`).
build_data_kept_name=generated
# A prune on a short disk sweeps them at once, not more often than this (minutes): the walk finds nothing new a minute after the last one, and a Mac whose disk stays short for days must not pay it on every submit.
tmpdir_short_disk_sweep_interval_min=30
# A NEW project copy (its first job) is seeded from a sibling copy of the same project (`seed_new_copy`) instead of installing its dependencies from scratch. The folders to carry are looked for down to this depth below the copy's root
# (the root's `node_modules`, each workspace's, `ios/Pods`)...
seed_find_depth=5
# The Mac's own cp, by its path: the one that knows `-c` (clonefile).
darwin_cp=/bin/cp
# ...and inside a cloned `node_modules` the build output a package left in itself does not come along; it sits at most this deep (`@scope/pkg/android/build` is 4).
seed_clean_depth=4
port_base_start=20000
port_block_size=100
index_lock_wait_sec=30
index_lock_max_age_min=2
# Scheduling: a job whose project has another job under way is kept out of Pueue's queue (stashed) so that it takes no slot (see «adding the job to Pueue»). The per-project mutex `p/<slug>/sched.lock` is held for a few Pueue
# calls; one that cannot be had in sched_lock_wait_sec is believed stale after sched_lock_max_age_min.
sched_lock_wait_sec=30
sched_lock_max_age_min=2
# `prepare` numbers a job under tmp/job-number.lock (`number_job`): a moment's hold, waited for this long at most; a holder older than the age limit (minutes) is stale whatever its pid says.
job_number_lock_wait_sec=30
job_number_lock_max_age_min=2
# A caller that waits for a stashed job looks this often (seconds) whether its predecessor ended without enqueueing it (a job SIGKILLed with its own watchdog); see `wait_for_task`.
stash_recheck_sec=5
# The lease watcher's kill of a queued job that Pueue could not answer about is tried again this often (seconds) until Pueue answers; see `kill_job_until_answered`.
kill_retry_sec=5
# A job's own Simulator device is named for its project; its steps are each bounded (a watchdog: there is no `timeout(1)` on a Mac).
ios_device_prefix=charness-
ios_device_list_sec=30
ios_device_create_sec=60
ios_device_boot_sec=60
ios_device_bootstatus_sec=180
ios_device_delete_sec=60
ios_device_shutdown_sec=60
# A `kill` that has given a job its grace (kill_grace_sec) before it SIGKILLs the group waits on for a job that is shutting its Simulator device down: what that step is bounded by, and this much more for the login session's agent to pick it up.
simulator_shutdown_slack_sec=10
# A command run inside a booted device (`simctl spawn`, `simctl getenv`) is given this long.
ios_device_spawn_sec=30
# The apps a dead simulator leaves behind (`end_device_leftover_processes`) get a TERM, and the same processes a KILL when still there after this many seconds.
leftover_kill_grace_sec=3
# Every `ps` the script runs for the simulators is given this long (Apple's `ps` sleeps and tries again on a transient error).
ps_call_sec=5
# `finish_job` tells the watch to stop and waits this long for it before a KILL.
simulator_watch_stop_sec=3
# After the Mac starts, CoreSimulator mounts the runtime disk images, and for minutes it may unmount and mount them again (its «scan and personalize» runs every 10 minutes); Xcode 27 shuts a simulator down without warning when
# its runtime is remounted (Apple's known issue 191574717). An iOS job booted into that window on 2026-12-16 lost its simulator 4 minutes in. So the `ios-device` step waits, while the Mac started less than
# ios_settle_boot_window_sec ago (and, once begun, until stable or its deadline), until the runtime its device runs on is Ready, mounted, and on the same mounts for ios_runtime_stable_sec of looks no more than
# ios_runtime_max_gap_sec apart; at any time for that runtime while it is listed with no image Ready and mounted. It looks every ios_runtime_poll_sec (each look's queries bounded by ios_runtime_list_sec) and never waits
# past ios_runtime_settle_max_sec: every query and sleep is cut to what is left, and then it goes on and says so. See `wait_for_ios_runtimes`.
ios_settle_boot_window_sec=1200
ios_runtime_stable_sec=600
ios_runtime_settle_max_sec=1200
ios_runtime_poll_sec=15
ios_runtime_list_sec=30
# A waiting step's note (`<work>/ios-runtimes.wait`) is rewritten at every look; `probe` believes one written this recently (minutes).
ios_runtime_wait_note_fresh_min=2
# Two looks that found the runtime usable on the same mounts count as one streak only when nobody stopped looking for longer than this — from the end of one look's queries to the start of the next (the sleep between
# looks is ios_runtime_poll_sec): a longer gap (a wait that was cancelled, the next job much later) may have hidden a remount and back.
ios_runtime_max_gap_sec=60
# While a job's command runs, its simulator is looked at every simulator_watch_sec (`watch_job_simulator`). It is lost when the runtime it booted from has been gone for simulator_lost_root_looks looks in a row, or one
# app instance that was seen under the device's live launchd_sim has run on with that launchd_sim gone and launchd as its parent for simulator_lost_orphan_looks looks in a row (`look_at_job_simulator`).
simulator_watch_sec=10
simulator_lost_root_looks=2
simulator_lost_orphan_looks=3

# ─────────────────────────── helpers ───────────────────────────

# The locale a job's commands run in: a UTF-8 one, never `C`. Tools that read the locale refuse or crash on `C` (CocoaPods: «Unicode Normalization
# not appropriate for ASCII-8BIT»), and a job that wants another one says so with -e LC_ALL=… (the job's variables are applied after this). The first
# of C.UTF-8 (Linux) and en_US.UTF-8 (macOS) that this machine has — judged by the charmap it gives — else C: a machine with neither is no worse.
pick_job_locale() {
  local candidate
  for candidate in C.UTF-8 en_US.UTF-8 en_US.utf8; do
    case $(LC_ALL=$candidate locale charmap 2> /dev/null) in
      [Uu][Tt][Ff]-8 | [Uu][Tt][Ff]8) printf '%s\n' "$candidate"; return 0 ;;
    esac
  done
  printf 'C\n'
}
job_locale=$(pick_job_locale)

die() {
  printf 'remote-run-runner: %s\n' "$*" >&2
  exit 125
}

# Own progress lines of a job, written into its log; the caller shows lines with this prefix on stderr.
say() {
  printf 'remote-run: %s\n' "$*"
}

pq() {
  "${PUEUE_BIN:-pueue}" ${PUEUE_CONFIG:+-c "$PUEUE_CONFIG"} "$@"
}

pueued_bin() {
  if [ -n "${PUEUE_BIN:-}" ] && [ -x "$(dirname "$PUEUE_BIN")/pueued" ]; then
    printf '%s\n' "$(dirname "$PUEUE_BIN")/pueued"
  else
    printf 'pueued\n'
  fi
}

# A name that is safe to use as one path component.
check_name() {
  case $1 in
    '' | *[!A-Za-z0-9._-]* | .*) die "bad name: $1" ;;
  esac
}

# A relative path inside a project: no leading slash, no ".." component.
check_relative_path() {
  case $1 in
    /*) return 1 ;;
  esac
  case "/$1/" in
    */../*) return 1 ;;
  esac
  return 0
}

# Sets found_job_dir to the folder of job $2 in work dir $1, in whichever project copy holds it (a job id names its job across the copies); fails when none does.
find_job_dir() {
  local candidate
  found_job_dir=
  for candidate in "$1"/p/*/jobs/"$2"; do
    [ -d "$candidate" ] && found_job_dir=$candidate && return 0
  done
  return 1
}

# Take the lock file $1 (`try_take_lock`, with no job folders and a holder older than $3 minutes counting as stale whatever its pid says), waiting for it up to $2
# seconds, trying again every 0.2 s. Fails when it could not be had in time. The scheduling, index and job-number locks are taken this way.
wait_for_lock_file() {
  local waited_since=$SECONDS
  until try_take_lock "$1" "" "$3"; do
    [ $((SECONDS - waited_since)) -ge "$2" ] && return 1
    nap 0.2
  done
}

# Sets work, slug, job and every directory derived from them. A slug of "-" means "the project this job id belongs to" (the commands
# that take only a job id): found by looking for the job's folder.
set_paths() {
  work=$1
  slug=${2:-}
  job=${3:-}
  if [ "$slug" = "-" ] && [ -n "$job" ]; then
    local found_job_dir
    find_job_dir "$work" "$job" || die "no such job: $job"
    slug=$(basename "$(dirname "$(dirname "$found_job_dir")")")
  fi
  check_name "$slug"
  proj="$work/p/$slug"
  tree="$proj/tree"
  jobs_dir="$proj/jobs"
  lock="$proj/lock"
  if [ -n "$job" ]; then
    case $job in *[!a-z0-9-]* | -*) die "bad job id: $job" ;; esac
    jd="$jobs_dir/$job"
    stage="$proj/stage/$job"
  fi
}

set_phase() {
  printf '%s\n' "$1" > "$jd/phase"
}

read_file() {
  cat "$1" 2>/dev/null
}

# A Mac that idle-sleeps in the middle of a job drops the link and stalls the build: while the process $1 runs, `caffeinate -i -w` holds
# the idle-sleep assertion and ends by itself with it. A sibling, not a wrapper: the command keeps its own signals and exit status.
# Its pid is left in keep_awake_pid (empty when none was started), for a caller that ends it sooner. Nothing on other systems, or where caffeinate is missing.
keep_awake_while() {
  keep_awake_pid=
  [ "$(uname -s)" = Darwin ] && command -v caffeinate > /dev/null 2>&1 || return 0
  caffeinate -i -w "$1" > /dev/null 2>&1 < /dev/null &
  keep_awake_pid=$!
}

# End the background job $1 of this shell with SIGTERM ($2 names another signal) and say nothing about its death. A shell reports a job a signal ended on ITS OWN stderr — `line N: PID Killed: 9  ( sleep … )`, in a
# job's output, at the first command after the death — whatever redirections the job itself has. Measured: bash 3.2.57 (the Mac's) reports a job ended by SIGKILL and one ended by SIGTERM, bash 5.3 only one ended by
# SIGKILL. A `wait` with stderr thrown away would take the report, but it cannot be used for a job
# that is stopped by TERM: its trap runs only when the foreground command it sits in ends, and the caller would stand there for it. The job is `disown`ed first, so the shell has no job left to report (and no `wait`
# for it can follow). An already ended job, or a pid that is none of this shell's, is nothing to complain about.
stop_background_job() {
  disown "$1" 2> /dev/null
  kill "-${2:-TERM}" "$1" > /dev/null 2>&1
}

# ─────────────────────────── the login session (always-on Mac) ───────────────────────────

# A Mac runner kept running by LaunchDaemons has no login session of its own, and Xcode's nested builds crash in the System session the daemons
# run in. The runner account's LaunchAgent (`charness-runner gui-agent`, runnerUtility/guiAgent.ts) runs in the account's GUI session while there
# is one; EVERY job's steps run THERE while it does (`gui_step_uses_agent`), through request folders under <state>/gui/requests/. A job that needs iOS
# (`needs-ios` in its folder, written for `--needs ios`) is refused with the reason when there is none, and `probe` says the same of `ios`; any other job
# then runs in the daemon as before. No auto-login, no guess.

# Does this runner's work go through a login session's agent: a paired runner that is kept running by an always-on service?
gui_session_expected() {
  read_runner_state
  [ -n "$runner_state" ] && [ "$(head -n 1 "$runner_state/service" 2> /dev/null)" = system-service ]
}

# A whole-number field of the agent's heartbeat file (one JSON line).
gui_agent_field() {
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$runner_state/gui/agent.json" 2> /dev/null | head -n 1
}

# Is the agent there: its process alive and its heartbeat fresh?
gui_agent_alive() {
  local pid beat now
  pid=$(gui_agent_field pid)
  beat=$(gui_agent_field beatAtMs)
  [ -n "$pid" ] && [ -n "$beat" ] || return 1
  kill -0 "$pid" 2> /dev/null || return 1
  now=$(($(date +%s) * 1000))
  [ $((now - beat)) -le $((gui_agent_stale_sec * 1000)) ]
}

# What a job that needs iOS is told when there is no login session to run it in (also what `probe` says of `ios`). A link that tried to put the agent in place
# itself (runnerUtility/guiAgentHeal.ts) and could not leaves `<cure> <reason>` in <state>/gui/install-failure: `login` — the definition is in place, so the account
# logging out and in loads it — or `admin` — it is not, and only a fresh admin line writes and loads it. A record without a cure word reads as `admin`.
gui_refusal_text() {
  local line cure reason
  line=$(head -n 1 "${runner_state:-}/gui/install-failure" 2> /dev/null | tr -d '[:cntrl:]')
  cure=${line%% *}
  case $line in
    *' '*) reason=${line#* } ;;
    *) reason= ;;
  esac
  case $cure in
    login) printf "ios build: the login session's agent could not be loaded (%s) - log out and back in as %s, or paste a fresh admin line from /runners in an admin account's terminal" "$reason" "$(id -un)" ;;
    admin) printf "ios build: the login session's agent could not be installed (%s) - paste a fresh admin line from /runners in an admin account's terminal" "$reason" ;;
    '') printf 'ios build: needs a login of %s' "$(id -un)" ;;
    *) printf "ios build: the login session's agent could not be installed (%s) - paste a fresh admin line from /runners in an admin account's terminal" "$line" ;;
  esac
}

# Does THIS job need the login session — it needs iOS (`needs-ios`), and the runner is an always-on service? Such a job is refused without one.
gui_job_needs_session() {
  [ -n "${jd:-}" ] && [ -f "$jd/needs-ios" ] && gui_session_expected
}

# Does THIS step go through the agent? On an always-on Mac EVERY job's steps do, while the login session exists (an iOS build is not always marked, and
# the session is what the account's own jobs would see); a job that needs iOS does even when it cannot (its step is cut, never run in the System session);
# any other job, with no session, runs in the daemon as it always did.
gui_step_uses_agent() {
  [ -n "${jd:-}" ] && gui_session_expected && { [ -f "$jd/needs-ios" ] || gui_agent_alive; }
}

# Refuse a job that needs iOS before it is queued when there is no session to run it in.
refuse_without_gui_session() {
  gui_job_needs_session || return 0
  gui_agent_alive || die "$(gui_refusal_text)"
}

# The start time of process $1 as `ps` says it, whitespace squeezed — the way runnerUtility/guiAgent.ts records and compares it (the C locale is this script's own).
gui_process_start() {
  ps -o lstart= -p "$1" 2> /dev/null | tr -s ' \t' ' ' | sed 's/^ //; s/ $//'
}

# Is process group $1 the group of the step whose leader started at $2 (`pgid-start` of the request folder)? The folders live on disk and a pid is handed out again
# — after a reboot, after a wrap — to something unrelated of the account (the Dock, the agent itself). So a recorded id is signalled only while the process with
# that pid still has the recorded start; or while no process has it and the group still has members (a pid is not handed out while a group carries it).
# No recorded start, or no `ps` to ask: not a group to signal.
gui_group_is_recorded() {
  local current
  [ -n "$2" ] && command -v ps > /dev/null 2>&1 || return 1
  current=$(gui_process_start "$1")
  if [ -n "$current" ]; then
    [ "$current" = "$2" ]
    return
  fi
  kill -0 -- "-$1" 2> /dev/null
}

# End the process group of a step the agent started (its id is in the request folder's `pgid`, its leader's start beside it): TERM, and KILL after the grace if
# anything is left. A step is a process group of its own (`setsid`), so an agent that died did not take it down — and the job's lock is released next, to a job
# that would run in the same tree beside an `xcodebuild` still writing into it.
gui_end_step_group() {
  local pgid recorded waited=0
  pgid=$(cat "$1/pgid" 2> /dev/null)
  # `cat`'s own stderr goes to /dev/null: a redirect of `tr`'s input from a file that is not there fails in the shell, before any `2>` of the command applies.
  recorded=$(cat "$1/pgid-start" 2> /dev/null | tr -s ' \t' ' ' | sed 's/^ //; s/ $//')
  case $pgid in '' | *[!0-9]*) return 0 ;; esac
  [ "$pgid" -gt 1 ] || return 0
  gui_group_is_recorded "$pgid" "$recorded" || return 0
  kill -TERM -- "-$pgid" 2> /dev/null || return 0
  while kill -0 -- "-$pgid" 2> /dev/null && [ "$waited" -lt $((kill_grace_sec * 5)) ]; do
    nap 0.2
    waited=$((waited + 1))
  done
  if gui_group_is_recorded "$pgid" "$recorded" && kill -KILL -- "-$pgid" 2> /dev/null; then
    # SIGKILL lands when each process is next scheduled: on a busy machine the group is still there when `kill` returns. The script goes on to release the job's lock, so it
    # waits (bounded) until no member is left — never beside one that is still dying.
    waited=0
    while kill -0 -- "-$pgid" 2> /dev/null && [ "$waited" -lt "$kill_settle_polls" ]; do
      nap 0.2
      waited=$((waited + 1))
    done
    # Past the bound the script cannot wait for ever, but it does not go on silently either: the job's output says a member of the group outlived SIGKILL.
    if kill -0 -- "-$pgid" 2> /dev/null; then
      say "the step's process group ($pgid) is still alive after SIGKILL: the job goes on, and its lock is released, beside it"
    fi
  fi
  return 0
}

# One step of a job, run by the agent in the login session: a request folder it picks up (`go` last), the step's output appended to the job's log by the agent
# itself, the exit code in `exit`. A kill is a `kill` file; the agent kills a step whose job script (`owner`, its start in `owner-start`) is gone.
# A job that needs iOS with no agent beating is refused here — no request is written for an agent that may appear a moment later and start a step nobody
# waits for. The step is cut with 125 when the agent stops, or is another instance than the one asked — and its process group is ended HERE, before the folder
# goes and the job's lock with it, on that path and on the one where a restarted agent answered 125 itself (`cut`); see gui_end_step_group.
gui_run_step() {
  local directory=$1
  local command_text=$2
  if [ -f "$jd/needs-ios" ] && ! gui_agent_alive; then
    say "$(gui_refusal_text)"
    step_code=125
    return 0
  fi
  gui_step_count=$((${gui_step_count:-0} + 1))
  local request="$runner_state/gui/requests/$job.$gui_step_count"
  local started_at
  started_at=$(gui_agent_field startedAtMs)
  rm -rf "$request"
  if ! mkdir -p "$request" 2> /dev/null; then
    say "the login session's agent folder cannot be written ($request)"
    step_code=125
    return 0
  fi
  printf '%s' "$directory" > "$request/cwd"
  printf '%s' "$command_text" > "$request/command"
  printf '%s' "$job_locale" > "$request/locale"
  printf '%s' "$jd/log" > "$request/log"
  printf '%s' "$$" > "$request/owner"
  gui_process_start "$$" > "$request/owner-start"
  # The agent applies the lines in order, a later one over an earlier (`parseJobEnvLines`): the runner's TMPDIR first (the job's own -e takes it back), the job's lines, then the runner's REMOTE_RUN_* (the job cannot).
  { print_runner_env_lines tmpdir; print_job_env_lines; print_runner_env_lines vars; } > "$request/env"
  # The step holds the Mac awake itself, as one the script runs does: the link's holder must not be the only one under a job (on 2026-12-06 a one-second gap at its renewal
  # let an idle Mac sleep with two jobs on it). Tied to this script, which waits for the step, and ended when the step is over: one per running step, none piling up.
  keep_awake_while "$$"
  local step_awake_pid=$keep_awake_pid
  : > "$request/go"
  local looks=0
  while [ ! -f "$request/exit" ]; do
    [ "$killed" -eq 1 ] && [ ! -f "$request/kill" ] && : > "$request/kill"
    looks=$((looks + 1))
    if [ $((looks % 5)) -eq 0 ] && { ! gui_agent_alive || [ "$(gui_agent_field startedAtMs)" != "$started_at" ]; }; then
      say "the login session's agent stopped while this step ran: the step was cut"
      gui_end_step_group "$request"
      [ -n "$step_awake_pid" ] && stop_background_job "$step_awake_pid"
      step_code=125
      rm -rf "$request"
      return 0
    fi
    nap 0.2
  done
  step_code=$(cat "$request/exit")
  case $step_code in '' | *[!0-9]*) step_code=125 ;; esac
  # A restarted agent cut the step (and told us so): its group got a TERM and gets its KILL after the grace — the job must not go on before it is gone.
  [ -f "$request/cut" ] && gui_end_step_group "$request"
  [ -n "$step_awake_pid" ] && stop_background_job "$step_awake_pid"
  rm -rf "$request"
}

# ─────────────────────────── probe ───────────────────────────

kb_to_mb() {
  awk -v kb="$1" 'BEGIN { printf "%d", kb / 1024 }'
}

# Where Linux tells about its processors; a test points it at a file of its own.
linux_cpuinfo_file=/proc/cpuinfo

# The model of a Linux machine's CPU. The kernel names it on x86 only; on ARM `lscpu` knows it, once per kind of core (`Icestorm-M1-Max`,
# `Firestorm-M1-Max`): every name is given once. Empty when neither has one (`lscpu` prints `-`, or is not installed).
read_linux_cpu_model() {
  local model
  model=$(sed -n 's/^model name[[:space:]]*:[[:space:]]*//p' "$linux_cpuinfo_file" | head -n 1)
  if [ -z "$model" ] && command -v lscpu > /dev/null 2>&1; then
    model=$(LC_ALL=C lscpu 2> /dev/null | sed -n 's/^[[:space:]]*Model name:[[:space:]]*//p' | awk '$0 != "-" && !seen[$0]++ { printf "%s%s", separator, $0; separator = " + " }')
  fi
  printf '%s' "$model"
}

probe_linux() {
  local os_name os_version
  os_name=Linux
  os_version=
  if [ -r /etc/os-release ]; then
    os_name=$(. /etc/os-release; printf '%s' "${NAME:-Linux}")
    os_version=$(. /etc/os-release; printf '%s' "${VERSION_ID:-}")
  fi
  echo "os_name=$os_name"
  echo "os_version=$os_version"
  echo "cpu_model=$(read_linux_cpu_model)"
  local threads cores
  threads=$(grep -c '^processor' "$linux_cpuinfo_file")
  cores=$(awk -F: '/^physical id/ { p = $2 } /^core id/ { print p ":" $2 }' "$linux_cpuinfo_file" | sort -u | wc -l | tr -d ' ')
  [ "$cores" -gt 0 ] 2> /dev/null || cores=$threads
  echo "cpu_cores=$cores"
  echo "cpu_threads=$threads"
  echo "load=$(cut -d' ' -f1 /proc/loadavg)"
  echo "ram_total_mb=$(kb_to_mb "$(sed -n 's/^MemTotal:[[:space:]]*\([0-9]*\).*/\1/p' /proc/meminfo)")"
  echo "ram_free_mb=$(kb_to_mb "$(sed -n 's/^MemAvailable:[[:space:]]*\([0-9]*\).*/\1/p' /proc/meminfo)")"
}

probe_darwin() {
  echo "os_name=$(sw_vers -productName 2> /dev/null || echo macOS)"
  echo "os_version=$(sw_vers -productVersion 2> /dev/null)"
  echo "cpu_model=$(sysctl -n machdep.cpu.brand_string 2> /dev/null)"
  echo "cpu_cores=$(sysctl -n hw.physicalcpu 2> /dev/null)"
  echo "cpu_threads=$(sysctl -n hw.logicalcpu 2> /dev/null)"
  echo "load=$(sysctl -n vm.loadavg 2> /dev/null | tr -d '{}' | awk '{ print $1 }')"
  local mem_bytes page_size free_pages
  mem_bytes=$(sysctl -n hw.memsize 2> /dev/null)
  page_size=$(sysctl -n hw.pagesize 2> /dev/null)
  free_pages=$(vm_stat 2> /dev/null | awk '/^Pages (free|inactive|speculative):/ { gsub("\\.", "", $NF); sum += $NF } END { print sum + 0 }')
  echo "ram_total_mb=$(awk -v b="$mem_bytes" 'BEGIN { printf "%d", b / 1048576 }')"
  echo "ram_free_mb=$(awk -v p="$free_pages" -v s="${page_size:-4096}" 'BEGIN { printf "%d", p * s / 1048576 }')"
}

# capability lines: cap_<name>=yes|no and cap_<name>_detail=<words>
probe_android() {
  local acceleration=
  case $(uname -s) in
    Linux) [ -r /dev/kvm ] && [ -w /dev/kvm ] && acceleration=KVM ;;
    Darwin) [ "$(sysctl -n kern.hv_support 2> /dev/null)" = 1 ] && acceleration=HVF ;;
  esac
  local emulator_path=
  local sdk_root
  for sdk_root in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}"; do
    [ -n "$sdk_root" ] && [ -x "$sdk_root/emulator/emulator" ] && emulator_path="$sdk_root/emulator/emulator" && break
  done
  [ -z "$emulator_path" ] && emulator_path=$(command -v emulator 2> /dev/null || true)
  if [ -n "$acceleration" ] && [ -n "$emulator_path" ]; then
    echo "cap_android=yes"
    echo "cap_android_detail=$acceleration, emulator"
  else
    echo "cap_android=no"
    if [ -z "$acceleration" ] && [ -z "$emulator_path" ]; then
      echo "cap_android_detail=no hardware acceleration, no emulator binary"
    elif [ -z "$acceleration" ]; then
      echo "cap_android_detail=no hardware acceleration (KVM / HVF)"
    else
      echo "cap_android_detail=no emulator binary"
    fi
  fi
}

probe_playwright() {
  local browsers_dir=${PLAYWRIGHT_BROWSERS_PATH:-}
  if [ -z "$browsers_dir" ]; then
    case $(uname -s) in
      Darwin) browsers_dir="$HOME/Library/Caches/ms-playwright" ;;
      *) browsers_dir="$HOME/.cache/ms-playwright" ;;
    esac
  fi
  local found=
  local kind
  for kind in chromium firefox webkit; do
    if ls -d "$browsers_dir/$kind-"* > /dev/null 2>&1; then
      found="${found:+$found, }$kind"
    fi
  done
  if [ -n "$found" ]; then
    echo "cap_playwright=yes"
    echo "cap_playwright_detail=$found"
  else
    echo "cap_playwright=no"
    echo "cap_playwright_detail=no browsers installed"
  fi
}

# Jobs by their files: running = a live job process, queued = submitted and not started, finished = has an exit file.
probe_jobs() {
  local running=0 queued=0
  local active_slugs=
  local job_dir slug pid
  for job_dir in "$work"/p/*/jobs/*/; do
    [ -d "$job_dir" ] || continue
    [ -f "$job_dir/exit" ] && continue
    [ -f "$job_dir/task-id" ] || continue
    slug=$(basename "$(dirname "$(dirname "$job_dir")")")
    pid=$(read_file "$job_dir/pid")
    if [ -n "$pid" ] && check_runner_pid_alive "$pid"; then
      running=$((running + 1))
    elif [ -z "$pid" ]; then
      queued=$((queued + 1))
    else
      continue
    fi
    case " $active_slugs " in
      *" $slug "*) ;;
      *) active_slugs="$active_slugs $slug" ;;
    esac
  done
  local project_count=0
  local counted
  for counted in $active_slugs; do project_count=$((project_count + 1)); done
  echo "jobs_running=$running"
  echo "jobs_queued=$queued"
  echo "jobs_projects=$project_count"
}

# disk_total_mb and disk_min_free_mb (what the runner wants kept free; 0 = no target) from the disk step's "<total kb> <free kb>" ($1), and whether the disk is short of it
# (probe_disk_is_short, acted on by cmd_probe once the slow questions are over).
probe_disk_target() {
  probe_disk_is_short=0
  local total_kb=${1%% *} free_kb=${1##* } target_kb
  case "$total_kb$free_kb" in
    '' | *[!0-9]*) return 0 ;;
  esac
  target_kb=$(get_min_free_kb "$total_kb")
  echo "disk_total_mb=$(kb_to_mb "$total_kb")"
  echo "disk_min_free_mb=$(kb_to_mb "$target_kb")"
  [ "$target_kb" -gt 0 ] && [ "$free_kb" -lt "$target_kb" ] && probe_disk_is_short=1
  return 0
}

# copies_count= / copies_size_mb= / copies_unmeasured= : the project copies, their size from the figures `measure-copies` wrote down (an out-of-date one still counts; the number of copies
# with no figure, or used since their figure was written, is copies_unmeasured). Asking never waits for a `du`: a missing figure starts the measuring detached — for a VIEW of the runners only (`probe <work> prune`): the probe a
# run or an `exec` makes first comes right before its `prepare`, and a walk over the copy about to be built would compete with the build.
probe_copies() {
  local count=0 total_kb=0 unmeasured=0 seed_groups= copy_group copy_dir size_file size_kb
  for copy_dir in "$work"/p/*/; do
    [ -d "$copy_dir" ] || continue
    count=$((count + 1))
    # `du` counts the blocks a clone shares with its source in full, so the total is more than the disk holds: the views say so when some copy is one (each copy's group is read once, counted after the loop).
    copy_group=$(get_copy_seed_group "$work" "$(basename "$copy_dir")")
    [ -z "$copy_group" ] || seed_groups="$seed_groups$copy_group"$'\n'
    size_file="${copy_dir}size-kb"
    size_kb=$(read_file "$size_file")
    case $size_kb in
      '' | *[!0-9]*) unmeasured=$((unmeasured + 1)) ;;
      *)
        total_kb=$((total_kb + size_kb))
        [ "${copy_dir}used" -nt "$size_file" ] && unmeasured=$((unmeasured + 1))
        ;;
    esac
  done
  echo "copies_count=$count"
  echo "copies_size_mb=$(kb_to_mb "$total_kb")"
  echo "copies_unmeasured=$unmeasured"
  echo "copies_cloned=$(count_copies_in_shared_groups "$seed_groups")"
  [ "$unmeasured" -gt 0 ] && [ "$probe_may_prune" = prune ] && start_detached_run "$work" measure-copies
  return 0
}

# The probe's slow questions — Pueue, the disk, Xcode and its simulators, Docker — are asked at once, each bounded by probe_step_sec, so
# a hung one costs that much in all, not that much each: the caller gives the whole probe 20 s, and a Mac with a slow simctl, a stalled
# mount and a sleeping Docker would otherwise read as offline. One step: output in $probe_dir/<name>.out, its status in <name>.status
# (137: it was cut off; no file: it never finished).
start_probe_step() {
  local name=$1
  local limit=$2
  shift 2
  ( run_bounded "$limit" "$@" > "$probe_dir/$name.out" 2> /dev/null; echo "$?" > "$probe_dir/$name.status" ) &
}

probe_step_status() {
  read_file "$probe_dir/$1.status"
}

probe_step_output() {
  read_file "$probe_dir/$1.out"
}

# What the tool of probe step $1 (the binary $2, asked for its `--version` by `probe_slow`) answered: its output as it was; `unknown` when the step was CUT OFF by probe_step_sec (137, the watchdog of
# run_bounded) — a loaded machine is slow at it, not without the tool, and a runner must not be refused for that; the word $3 (`none` / `missing`) when the binary is not on this PATH — a job that calls it
# ends with exit 127 — or is there and fails at once (a wrong-architecture binary, a missing library, a crash: a job that calls it fails too, and `unknown` would hide that). Each caller shapes the output of its tool.
probe_answered_version() {
  local step=$1 binary=$2 absent_word=$3
  command -v "$binary" > /dev/null 2>&1 || { echo "$absent_word"; return 0; }
  case "$(probe_step_status "$step")" in
    0) probe_step_output "$step" ;;
    137) echo unknown ;;
    *) echo "$absent_word" ;;
  esac
}

# The simulators of OLDER runtimes than the newest of the same platform and major (`iOS 26.5` next to `iOS 27.1` is not older: another major; `iOS 26.4` next to `iOS 26.5` is), from the text of
# `xcrun simctl list devices available` on stdin: `iOS 26.4:11,watchOS 11.0:2` (runtime:devices), nothing when there are none. Only information: nothing here deletes anything.
list_older_simulator_runtimes() {
  awk '
    # The order of two versions of the SAME major (the major is the group, so it is not part of the rank).
    function key(version,   parts, count) {
      count = split(version, parts, ".")
      return (count > 1 ? parts[2] : 0) * 1000 + (count > 2 ? parts[3] : 0)
    }
    /^-- / {
      runtime = ""
      header = $0
      sub(/^-- /, "", header)
      sub(/ --$/, "", header)
      if (match(header, /^[A-Za-z]+ [0-9]+(\.[0-9]+)*/)) {
        runtime = substr(header, RSTART, RLENGTH)
        split(runtime, words, " ")
        split(words[2], numbers, ".")
        group[runtime] = words[1] " " numbers[1]
        rank[runtime] = key(words[2])
        if (!(runtime in listed)) { listed[runtime] = 1; order[++count] = runtime }
        if (!(group[runtime] in newest) || rank[runtime] > newest[group[runtime]]) newest[group[runtime]] = rank[runtime]
      }
      next
    }
    /^ +[^ ].*\([A-Za-z ]+\) *$/ { if (runtime != "") devices[runtime]++ }
    END {
      for (index_ = 1; index_ <= count; index_++) {
        runtime = order[index_]
        if (devices[runtime] > 0 && rank[runtime] < newest[group[runtime]]) {
          output = output (output == "" ? "" : ",") runtime ":" devices[runtime]
        }
      }
      if (output != "") print output
    }
  '
}

probe_slow() {
  mkdir -p "$work/tmp"
  probe_dir="$work/tmp/probe.$$.$RANDOM"
  mkdir -p "$probe_dir" || return 1
  local is_darwin=0
  [ "$(uname -s)" = Darwin ] && is_darwin=1
  local has_docker=0
  command -v docker > /dev/null 2>&1 && has_docker=1
  start_probe_step pueue "$probe_step_sec" "${PUEUE_BIN:-pueue}" ${PUEUE_CONFIG:+-c "$PUEUE_CONFIG"} --version
  start_probe_step disk "$probe_step_sec" df -Pk "$work"
  if [ "$is_darwin" -eq 1 ]; then
    start_probe_step xcode "$probe_step_sec" xcodebuild -version
    start_probe_step simctl "$probe_step_sec" xcrun simctl list devices available
  fi
  [ "$has_docker" -eq 1 ] && start_probe_step docker "$probe_step_sec" docker info
  # The tools of a job as THIS call sees them: the PATH a job runs with is the one of the ssh command that queued it, and so is the probe's.
  # `yarn` may be Corepack's shim, which would fetch a yarn on its first run — never ask it to wait for an answer from the user.
  command -v node > /dev/null 2>&1 && start_probe_step node "$probe_step_sec" node --version
  command -v yarn > /dev/null 2>&1 && start_probe_step yarn "$probe_step_sec" env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 yarn --version
  wait

  echo "disk_free_mb=$(kb_to_mb "$(probe_step_output disk | awk 'NR == 2 { print $4 }')")"
  probe_disk_target "$(probe_step_output disk | awk 'NR == 2 { print $2, $4 }')"
  echo "job_node=$(probe_answered_version node node none | head -n 1 | cut -c1-40)"
  echo "job_yarn=$(probe_answered_version yarn yarn none | head -n 1 | cut -c1-40)"
  echo "pueue=$(probe_answered_version pueue "${PUEUE_BIN:-pueue}" missing | awk '{ print $NF }')"
  if [ "$is_darwin" -eq 0 ]; then
    echo "cap_ios=no"
    echo "cap_ios_detail=$(uname -s)"
  elif [ "$(probe_step_status xcode)" = 0 ]; then
    local xcode_version
    xcode_version=$(probe_step_output xcode | head -n 1 | sed 's/^Xcode //')
    local older_runtimes
    if gui_session_expected && ! gui_agent_alive; then
      # An always-on Mac runs its iOS work in the account's login session: with none, builds crash (Xcode's nested builds) and the Simulator will not boot.
      echo "cap_ios=no"
      echo "cap_ios_detail=$(gui_refusal_text)"
    elif [ "${ios_boot_status:-}" = failed ]; then
      # Xcode is there, but the runner's own check failed. The Simulator refusing to boot is Apple's rule (none is available outside a login
      # session); any other reason (no runtime installed, the device could not be created) is shown as it is — the login session would be a
      # wrong cure. «the Simulator did not» is `iosBootFailureReasonPrefix` in runnerUtility/iosCheck.ts.
      echo "cap_ios=no"
      case "$ios_boot_detail" in
        "the Simulator did not"*) echo "cap_ios_detail=needs the runner user's login session" ;;
        ?*) echo "cap_ios_detail=the iOS Simulator check failed: $ios_boot_detail" ;;
        *) echo "cap_ios_detail=the iOS Simulator check failed" ;;
      esac
    elif [ -n "$runner_state" ] && [ -z "$ios_boot_status" ]; then
      # A paired runner writes its record every time its link starts: none yet means the check of THIS start is still running, and an
      # answer from an earlier start (another account, another kind of service) must not be offered meanwhile.
      echo "cap_ios=no"
      echo "cap_ios_detail=the iOS Simulator is being checked"
    else
      echo "cap_ios=yes"
      # Jobs that wait for the runtimes after a restart are held, not refused: `ios` stays yes (a `no` would turn a submit away) and the detail says why they wait — first, as `runners` shows 80 characters of it.
      local runtime_wait
      runtime_wait=$(describe_ios_runtime_wait)
      if [ "$(probe_step_status simctl)" = 0 ]; then
        echo "cap_ios_detail=${runtime_wait:+$runtime_wait; }Xcode $xcode_version, $(probe_step_output simctl | grep -c '(Shutdown)\|(Booted)') simulators"
        older_runtimes=$(probe_step_output simctl | list_older_simulator_runtimes)
        [ -z "$older_runtimes" ] || echo "sim_older_runtimes=$older_runtimes"
        # The only place the daily cleanup of the simulators is allowed from: iOS works here (not «no login session», not a failed or running Simulator check) and simctl answered.
        probe_may_clean_simulators=1
      else
        # A slow simctl is no reason to say there is no Xcode, nor to invent a simulator count.
        echo "cap_ios_detail=${runtime_wait:+$runtime_wait; }Xcode $xcode_version"
      fi
    fi
  else
    echo "cap_ios=no"
    if [ "$(probe_step_status xcode)" = 137 ] || [ -z "$(probe_step_status xcode)" ]; then
      echo "cap_ios_detail=Xcode did not answer in time"
    else
      echo "cap_ios_detail=Xcode not found"
    fi
  fi
  if [ "$has_docker" -eq 0 ]; then
    echo "cap_docker=no"
    echo "cap_docker_detail=docker not installed"
  elif [ "$(probe_step_status docker)" = 0 ]; then
    echo "cap_docker=yes"
    echo "cap_docker_detail="
  else
    echo "cap_docker=no"
    echo "cap_docker_detail=daemon not reachable"
  fi
  rm -rf "$probe_dir"
}

# The state folder of the charness-runner this work dir belongs to (sets runner_state; empty for a hand-made runner), and what it says
# about the machine: sets ios_boot_status (ok | failed | unchecked, empty off a Mac or without a check) and ios_boot_detail; for a check that
# passed also ios_device_type and ios_runtime (the device type and runtime it booted: what a job's own Simulator device is made of).
read_runner_state() {
  runner_state=
  ios_boot_status=
  ios_boot_detail=
  ios_device_type=
  ios_runtime=
  local candidate
  candidate=$(dirname "$work")
  [ "$(basename "$work")" = work ] && [ -f "$candidate/config.json" ] && [ -d "$candidate/keys" ] || return 0
  runner_state=$candidate
  local check="$runner_state/ios-check.json"
  [ -f "$check" ] || return 0
  if grep -q '"status"[[:space:]]*:[[:space:]]*"pass"' "$check"; then
    ios_boot_status=ok
    ios_device_type=$(sed -n 's/.*"deviceTypeId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$check" | head -n 1)
    ios_runtime=$(sed -n 's/.*"runtimeId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$check" | head -n 1)
  elif grep -q '"status"[[:space:]]*:[[:space:]]*"fail"' "$check"; then
    ios_boot_status=failed
  else
    ios_boot_status=unchecked
  fi
  ios_boot_detail=$(sed -n 's/.*"reason"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$check" | head -n 1)
}

# awake= (caffeinate | systemd-inhibit | no) and awake_detail= of a paired runner: how its link keeps the machine awake, from `<state>/awake` (one line,
# `<method> <holder pid>` or `none <reason>`; runnerUtility/keepAwake.ts). A holder that is gone is `no`, whatever the file says; no file (a link of an older
# version, or none ever started) says nothing.
probe_awake() {
  local awake_file="$runner_state/awake" method detail
  [ -f "$awake_file" ] || return 0
  read -r method detail < "$awake_file"
  case $method in
    caffeinate | systemd-inhibit)
      case $detail in
        '' | *[!0-9]*) echo "awake=no"; echo "awake_detail=the state of the sleep assertion is unreadable" ;;
        *)
          if kill -0 "$detail" 2> /dev/null; then
            echo "awake=$method"
          else
            echo "awake=no"
            echo "awake_detail=the $method process of the link is gone"
          fi
          ;;
      esac
      ;;
    none)
      echo "awake=no"
      echo "awake_detail=$detail"
      ;;
  esac
}

# paused= / service= / runner_version= / ios_boot= / awake= of a paired runner (nothing for a hand-made one).
probe_runner_state() {
  [ -n "$runner_state" ] || return 0
  if [ -f "$runner_state/paused" ]; then echo "paused=yes"; else echo "paused=no"; fi
  local service
  service=$(head -n 1 "$runner_state/service" 2> /dev/null)
  case $service in
    user-service | system-service) echo "service=$service" ;;
    '') echo "service=foreground" ;;
    *) echo "service=unknown" ;;
  esac
  echo "runner_version=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$runner_state/current/package.json" 2> /dev/null | head -n 1)"
  [ -n "$ios_boot_status" ] && echo "ios_boot=$ios_boot_status"
  [ -n "$ios_boot_detail" ] && echo "ios_boot_detail=$ios_boot_detail"
  probe_awake
  return 0
}

cmd_probe() {
  work=$1
  # $2 = `prune`: the caller is a VIEW of the runners (`charness runners`, the bot's /runners) and may start the background prune on a short disk. The probe that picks a runner for a run or an `exec`
  # never does: that prune has no copy to keep, and the project about to be used is typically the least recently used one — the very one it would take before the job's own `prepare` arrives.
  probe_may_prune=${2:-}
  mkdir -p "$work" 2> /dev/null
  # The scheduling safety net is NOT part of the answer: it waits for the project's scheduling mutex (up to sched_lock_wait_sec) and asks Pueue (no limit of its own), and a probe that did both while a job was
  # being queued — on a Mac with load 129 — outlived the caller's 20 s and read as «offline» (measured: a starting job and a Pueue that takes 25 s to answer made the probe take 25.8 s, 0.4 s without the job).
  # It runs detached, one at a time (see `start_detached_run`).
  start_detached_run "$work" settle-queue
  read_runner_state
  echo "os=$(uname -s)"
  echo "arch=$(uname -m)"
  echo "kernel=$(uname -r)"
  case $(uname -s) in
    Linux) probe_linux ;;
    Darwin) probe_darwin ;;
  esac
  probe_may_clean_simulators=0
  probe_slow
  # A Mac whose iOS works forgets the simulators of runtimes that are gone, when a view of the runners asks (a run or an `exec` never waits for it: it is started detached, and at most once in 24 hours).
  [ "$probe_may_clean_simulators" -eq 1 ] && [ "$probe_may_prune" = prune ] && start_simctl_cleanup_if_due
  # A disk short of free space frees itself, when a view of the runners asks for it: the prune runs detached (a probe must answer in seconds, removing a copy takes minutes).
  [ "${probe_disk_is_short:-0}" -eq 1 ] && [ "$probe_may_prune" = prune ] && start_detached_run "$work" prune
  probe_copies
  probe_jobs
  probe_android
  probe_playwright
  probe_runner_state
}

# ─────────────────────────── pueue ───────────────────────────

# Start the daemon once when it does not answer, with its output away from the ssh channel (it would keep the call open).
ensure_pueued() {
  if pq status > /dev/null 2>&1; then
    return 0
  fi
  "$(pueued_bin)" ${PUEUE_CONFIG:+-c "$PUEUE_CONFIG"} -d > /dev/null 2>&1 < /dev/null
  local started=$SECONDS
  while [ $((SECONDS - started)) -lt "$pueue_start_wait_sec" ]; do
    pq status > /dev/null 2>&1 && return 0
    sleep 0.2
  done
  return 1
}

# groups = "name=parallel,name=parallel". Fails (after trying every pair) when Pueue refused a limit; `prepare` goes on regardless, `apply-groups` says so.
apply_groups() {
  local pair name parallel failed=0
  while IFS= read -r pair; do
    name=${pair%%=*}
    parallel=${pair#*=}
    [ -n "$name" ] || continue
    [ "$name" = default ] || pq group add "$name" > /dev/null 2>&1
    pq parallel -g "$name" "$parallel" > /dev/null 2>&1 || failed=1
  done <<< "$(printf '%s\n' "$1" | tr ',' '\n')"
  return "$failed"
}

# ─────────────────────────── prepare / prune ───────────────────────────

# Number a job of the prefix $2 (`mac-`) in work dir $1: sets numbered_job to `<prefix><n>`. One counter per work dir (`<work>/job-number`), so every hub that shares this runner gets distinct numbers; changed
# under a lock of its own, `tmp/job-number.lock` (`wait_for_lock_file`, waited for job_number_lock_wait_sec at most). A number whose job folder exists in some copy (a counter that was lost or set back) is skipped.
number_job() {
  local work=$1 prefix=$2 lock n found_job_dir
  case $prefix in *[!a-z0-9-]* | -*) die "bad job id prefix: $prefix" ;; esac
  mkdir -p "$work/tmp" || die "cannot create the layout under $work"
  lock="$work/tmp/job-number.lock"
  wait_for_lock_file "$lock" "$job_number_lock_wait_sec" "$job_number_lock_max_age_min" || die "could not number the job: its counter stayed locked"
  n=$(read_file "$work/job-number")
  case $n in '' | *[!0-9]*) n=0 ;; esac
  n=$((n + 1))
  while find_job_dir "$work" "$prefix$n"; do
    n=$((n + 1))
  done
  # Written before the lock goes: the next one counts from it. The job folder itself is made by `prepare` right after.
  if ! { printf '%s\n' "$n" > "$work/job-number.tmp" && mv -f "$work/job-number.tmp" "$work/job-number"; }; then
    release_own_lock "$lock"
    die "could not number the job: $work/job-number cannot be written"
  fi
  release_own_lock "$lock"
  numbered_job="$prefix$n"
}

# `prepare <work> <slug> <job> [groups] [project key] [install key]`: <job> ending in `-` (`mac-`) asks this runner to number the job (`number_job`); the answer then carries `job=<id>`. A whole id (an older hub sharing
# this runner) is taken as it is.
cmd_prepare() {
  local numbered_job=${3:-}
  case $numbered_job in
    *-) number_job "$1" "$numbered_job" ;;
  esac
  set_paths "$1" "$2" "$numbered_job"
  local groups=${4:-} project_key=${5:-} install_key=${6:-} seed_slug=
  # A whole id is made on the caller's side: one already used in any copy would make two jobs share one id. A folder of this copy without a description is a retry of this very prepare.
  local found_job_dir
  if [ -e "$jd/meta.json" ] || [ -e "$jd/task-id" ] || { [ ! -d "$jd" ] && find_job_dir "$work" "$job"; }; then
    die "job id already in use: $job"
  fi
  mkdir -p "$work/bin" "$tree" "$proj/stage" "$jobs_dir" "$stage" "$jd" || die "cannot create the layout under $work"
  : > "$jd/log"
  touch "$proj/used"
  if ! ensure_pueued; then
    die "Pueue daemon is not reachable and could not be started (check PUEUE_BIN / the pueue settings of this runner)"
  fi
  apply_groups "$groups"
  enqueue_idle_stashed "$work"
  # The caller may hang up while this removes copies for minutes (its call has a time limit): writing a report line to a closed pipe is no reason to die half-way (SIGPIPE would end the removal after
  # the copy it is at). Only here: elsewhere a closed pipe still ends a pipeline early, as it should.
  trap '' PIPE
  # A NEW copy is seeded from its best sibling by its first job (`seed_new_copy`): the prune of this submit must not take that copy first. The repository and the install key are the main box's words for what the job will say.
  if [ ! -f "$proj/manifest" ]; then
    seed_slug=$(list_seed_siblings "$slug" "$install_key" "$project_key")
    seed_slug=${seed_slug%%$'\n'*}
  fi
  prune_work "$work" "$slug" wait "$seed_slug"
  trap - PIPE
  start_tmpdir_sweep_if_due "$work"
  # A prune that ran at the same moment may have taken the folder this job was just given (its copy looked unused): say so, never answer with a folder that is gone.
  [ -d "$jd" ] || die "the project copy was being removed while this job was prepared — submit again"
  refuse_when_disk_is_short
  echo "job=$job"
  echo "work=$(cd "$work" && pwd -P)"
}

# `apply-groups <work> <groups>`: the same Pueue steps as `prepare`, nothing else. Pueue's `parallel` is a gate for STARTS: a lowered limit never stops a task that runs, queued
# tasks start once fewer than the new limit run.
cmd_apply_groups() {
  work=$1
  mkdir -p "$work" 2> /dev/null
  ensure_pueued || die "Pueue daemon is not reachable and could not be started (check PUEUE_BIN / the pueue settings of this runner)"
  apply_groups "${2:-}" || die "Pueue refused a parallel limit (${2:-})"
}

# Has the job in folder $1 ended? It wrote its exit file; or it never got a Pueue task (its submit failed half-way); or its process is
# gone (a runner script of an earlier version SIGKILLed it without recording that). One that waits in the queue, or runs, has not.
check_job_dir_ended() {
  [ -f "$1/exit" ] && return 0
  [ -f "$1/task-id" ] || return 0
  local recorded_pid
  recorded_pid=$(read_file "$1/pid")
  [ -n "$recorded_pid" ] && ! check_runner_pid_alive "$recorded_pid"
}

# Ask Pueue about the task $1 of job $2: sets job_task_state to `present` (it holds a task with that number and the job's label), `done` (that task has finished) or `absent`. Fails - and sets nothing - when Pueue does not answer
# or answers with something that is not its task list: only an ANSWER may say that a task is gone.
read_job_task_state() {
  local reply
  job_task_state=
  reply=$(pq status --json "label=rr-$2" < /dev/null 2> /dev/null) || return 1
  case $reply in
    *'"tasks"'*) ;;
    *) return 1 ;;
  esac
  if ! printf '%s\n' "$reply" | grep -Eq "\"$1\": ?\{ ?\"id\": ?$1[,}]"; then
    job_task_state=absent
  elif printf '%s\n' "$reply" | grep -Eq '"status": ?\{ ?"Done"'; then
    job_task_state=done
  else
    job_task_state=present
  fi
  return 0
}

# Is Pueue's task number $1 the task of job $2? Pueue hands a number it has freed (a task that was removed, or cleaned) to the next task
# added - after a `reset` it counts from 0 again - and `pueue wait` / `pueue remove` / `pueue kill` of a number act on whoever holds it: so a job's recorded number is only good while the task
# under it carries the job's own label. The label filter is Pueue's (`status --json label=…`: an exact match), the answer the task's id. A Pueue that does not answer confirms nothing.
check_task_belongs_to_job() {
  read_job_task_state "$1" "$2" && [ "$job_task_state" != absent ]
}

# Remove: jobs older than the keep time (and their Pueue tasks), leftover stage dirs, project copies unused for long. $4 = the copy a new copy's first job is going to be seeded from: removed last. $3 = `skip`: when another prune is at the copy-removal step,
# leave that step to it (the probe's detached prune); otherwise wait for it, bounded (a submit's: it needs the disk's free figure AFTER the other one is done).
prune_work() {
  local work_dir=$1
  local keep_slug=${2:-}
  local when_busy=${3:-wait}
  local seed_slug=${4:-}
  remove_finished_tmpdir_removals "$work_dir"
  [ -d "$work_dir/p" ] || return 0
  find "$work_dir/p" -mindepth 3 -maxdepth 3 -path '*/jobs/*' -type d -mtime +"$job_keep_days" 2> /dev/null | while IFS= read -r old_job; do
    check_job_dir_ended "$old_job" || continue
    task=$(read_file "$old_job/task-id")
    if [ -n "$task" ] && [ ! -f "$old_job/task-removed" ] && check_task_belongs_to_job "$task" "$(basename "$old_job")"; then
      pq remove "$task" > /dev/null 2>&1
    fi
    rm -rf "$old_job"
  done
  find "$work_dir/p" -mindepth 3 -maxdepth 3 -path '*/stage/*' -type d -mtime +"$stage_keep_days" 2> /dev/null | while IFS= read -r old_stage; do
    # A job that is queued in Pueue (a task, no exit yet) has not applied its stage: behind a busy group it can wait for days.
    check_job_dir_ended "$(dirname "$(dirname "$old_stage")")/jobs/$(basename "$old_stage")" || continue
    rm -rf "$old_stage"
  done
  # Lease state of a watcher that was killed hard (a live one rewrites its beat every few seconds, so its folder is never this old).
  find "$work_dir/tmp" -mindepth 1 -maxdepth 1 -mtime +"$stage_keep_days" 2> /dev/null | while IFS= read -r old_lease; do
    rm -rf "$old_lease"
  done
  begin_copy_removal "$work_dir" "$when_busy" || return 0
  remove_leftover_trash "$work_dir"
  prune_idle_copies "$work_dir" "$keep_slug" "$seed_slug"
  # A short disk gives up the stale files of the TMPDIRs, and the Xcode build data of the copies idle for a day, before it gives up a copy (at most every tmpdir_short_disk_sweep_interval_min minutes: see there).
  check_disk_is_short "$work_dir" && take_tmpdir_sweep_turn "$work_dir" "$tmpdir_short_disk_sweep_interval_min" && sweep_idle_copies "$work_dir"
  prune_copies_for_space "$work_dir" "$keep_slug" "$seed_slug"
  end_copy_removal "$work_dir"
}

cmd_prune() {
  prune_work "$1" "" skip
}

# ─────────────────────────── project copies: age, free space, size ───────────────────────────

# The settings a runner's config can replace arrive in the environment of every call (the main box sets them from runners.json / the registry); a
# value that is not a plain number is the same as none.
get_copy_keep_days() {
  case ${REMOTE_RUN_COPY_MAX_IDLE_DAYS:-} in
    '' | *[!0-9]*) ;;
    *) [ "$((10#$REMOTE_RUN_COPY_MAX_IDLE_DAYS))" -gt 0 ] && { printf '%s\n' "$((10#$REMOTE_RUN_COPY_MAX_IDLE_DAYS))"; return 0; } ;;
  esac
  printf '%s\n' "$copy_keep_days"
}

# disk_total_kb and disk_free_kb of the disk under directory $1 (`df -Pk`: 1024-byte blocks, the same layout on Linux and macOS); both empty when df says nothing usable.
read_disk_kb() {
  local line
  line=$(df -Pk "$1" 2> /dev/null | awk 'NR == 2 { print $2, $4 }')
  disk_total_kb=${line%% *}
  disk_free_kb=${line##* }
  case "$disk_total_kb$disk_free_kb" in
    '' | *[!0-9]*) disk_total_kb=; disk_free_kb= ;;
  esac
}

# The free space (KiB) the disk should keep, given its total size $1; 0 = no target.
get_min_free_kb() {
  case ${REMOTE_RUN_MIN_FREE_GB:-} in
    '' | *[!0-9]*) ;;
    *) printf '%s\n' "$((10#$REMOTE_RUN_MIN_FREE_GB * kib_per_gib))"; return 0 ;;
  esac
  local cap_kb=$((min_free_cap_gb * kib_per_gib))
  local share_kb=$(($1 * min_free_percent / 100))
  if [ "$share_kb" -lt "$cap_kb" ]; then printf '%s\n' "$share_kb"; else printf '%s\n' "$cap_kb"; fi
}

# Is the disk under directory $1 short of its free-space target? Sets disk_total_kb, disk_free_kb and min_free_kb; false when the target is off or the disk unreadable.
check_disk_is_short() {
  read_disk_kb "$1"
  [ -n "$disk_free_kb" ] || return 1
  min_free_kb=$(get_min_free_kb "$disk_total_kb")
  [ "$min_free_kb" -gt 0 ] && [ "$disk_free_kb" -lt "$min_free_kb" ]
}

# Is process $1 alive AND one of this script's own (`bash …/runner-<hash>.sh …`, or `…/runner.sh` run from a checkout)? A pid written into a job folder, a lock, a marker, a trash name or a pid file outlives its
# process, and after a crash or a reboot the number may belong to a daemon: `kill -0` alone would keep a copy "in use" for good, a project's queue stuck behind a lock no job holds, and a `kill` would signal a
# stranger. The name is matched as the script's exact file name — `runner-<8 hex>.sh` (what `runnerClient.ts` uploads; any version counts) or `runner.sh` — as the LAST path component: a `case` pattern's `*` also
# crosses `/`, so a looser `*/runner-*.sh` would take `…/runner-01/runsvc.sh` (a self-hosted GitHub runner's service, long-lived on a build Mac) for ours. `ps -ww` asks for the whole command line: procps cuts
# the column to an exported `$COLUMNS` even into a pipe, and a cut line would read a LIVE job, lock holder or exec as a stranger. A `ps` that cannot answer (not there, or a BusyBox one that rejects `-ww`, `-p` or
# `-o command=`) says nothing about the process that `kill -0` just saw alive: it counts as alive.
check_runner_pid_alive() {
  case $1 in '' | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2> /dev/null || return 1
  command -v ps > /dev/null 2>&1 || return 0
  local command_line
  command_line=$(ps -ww -p "$1" -o command= 2> /dev/null) || return 0
  [ -n "$command_line" ] || return 0
  case $command_line in
    */runner-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].sh | */runner-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].sh[\ \;]* | */runner.sh | */runner.sh[\ \;]*) return 0 ;;
  esac
  return 1
}

# Is an `exec` running in the copy in folder $1? `exec` takes no lock and leaves no job folder: its marker is `exec.<pid>`, written by `cmd_exec`. The marker of a pid that is gone, or that a reboot gave to a process that is not
# the script's, is cleared.
check_copy_has_live_exec() {
  local marker marker_pid
  for marker in "$1"/exec.*; do
    [ -e "$marker" ] || continue
    marker_pid=${marker##*/exec.}
    case $marker_pid in '' | *[!0-9]*) continue ;; esac
    check_runner_pid_alive "$marker_pid" && return 0
    rm -f "$marker"
  done
  return 1
}

# Is the project copy in folder $1 in use — never to be removed? Its lock is held by a live job; or an `exec` runs in it (`exec.<pid>`: exec takes no lock and leaves no job folder, so it writes this
# marker, and a marker of a process that is gone is cleared); or a job of it waits or runs; or a job ended less than result_keep_min ago (its result files are about to be fetched); or a job of
# it is being submitted (no task yet, no exit, and its job folder or its stage folder touched less than pending_submit_grace_min ago: a long upload only moves files in the stage folder).
# When it is, copy_busy_kind (exec | running | queued | submitting | results | lock — the most telling first) and copy_busy_job (the job id, or `-`) say why: `clean` tells its caller.
check_copy_dir_is_busy() {
  local copy_dir=$1
  copy_busy_kind=
  copy_busy_job=-
  if check_copy_has_live_exec "$copy_dir"; then
    copy_busy_kind=exec
    return 0
  fi
  local job_dir job_name
  for job_dir in "$copy_dir"/jobs/*/; do
    [ -d "$job_dir" ] || continue
    job_name=$(basename "$job_dir")
    if [ -f "$job_dir/exit" ]; then
      # A job that ended lately has its result files and log here until whoever submitted it has fetched them: `wait`, `fetch` and a foreground run leave the `fetched` mark when they have. A `clean` believes the mark
      # (it was asked for this copy), the prune does not look for it (it only guesses).
      if [ -n "$(find "$job_dir/exit" -maxdepth 0 -mmin -"$result_keep_min" 2> /dev/null)" ] && ! { [ "$clean_ignores_fetched" -eq 1 ] && [ -f "$job_dir/fetched" ]; }; then
        copy_busy_kind=results
        copy_busy_job=$job_name
        return 0
      fi
      continue
    fi
    if ! check_job_dir_ended "$job_dir"; then
      copy_busy_kind=queued
      [ -n "$(read_file "$job_dir/pid")" ] && copy_busy_kind=running
      copy_busy_job=$job_name
      return 0
    fi
    # No task yet, no exit: a submit that is still sending its files looks like this; a job nobody touched for a while is one that failed half-way.
    if [ -n "$(find "$job_dir" -maxdepth 0 -mmin -"$pending_submit_grace_min" 2> /dev/null)" ] ||
      [ -n "$(find "$copy_dir/stage/$job_name" -cmin -"$pending_submit_grace_min" 2> /dev/null | head -n 1)" ]; then
      copy_busy_kind=submitting
      copy_busy_job=$job_name
      return 0
    fi
  done
  # The lock is looked at LAST: a job that runs holds it, and «job X is running» says more than «its lock is held by X». What is left is a lock whose holder shows in no job folder.
  if [ -e "$copy_dir/lock" ] && ! ( lock="$copy_dir/lock"; jobs_dir="$copy_dir/jobs"; check_lock_is_stale ); then
    local holder_pid holder_job
    read_lock_holder "$copy_dir/lock"
    copy_busy_kind=lock
    copy_busy_job=${holder_job:--}
    return 0
  fi
  return 1
}

# The same for slug $2 under work dir $1. A name that is not a plain slug is not ours to judge: it counts as in use.
check_copy_is_busy() {
  case $2 in
    '' | *[!A-Za-z0-9._-]* | .*) copy_busy_kind=name; copy_busy_job=-; return 0 ;;
  esac
  check_copy_dir_is_busy "$1/p/$2"
}

# The copy-removal step is one at a time per work dir: of copies being removed by a prune that is still at it, a second prune would remove more than needed (the disk's free figure moves only when the
# first one's `rm` ends) and `rm` the same folders. Its lock is `tmp/prune.lock`, made and broken by the project lock's own helpers (`create_lock_file`: the exclusive create, so the creator wins whatever the
# clocks say; `check_lock_is_stale`; `break_stale_lock`: the generation-numbered right to break) — here with no job (`job` empty), `lock_max_age_min` set so a holder that has been at it for hours does not count
# (a pid can be given to anything), and the pid test being `check_runner_pid_alive`. Fails when the lock is held, or when another process is breaking a stale one (it looks again soon). The project lock's
# proof of the break (a named holder is gone for good) covers a holder that is gone; a lock broken for its AGE has a live holder, so there a holder that ends at that very moment can have its lock replaced by a
# new one that is then removed: two prunes at once for a few milliseconds after a two-hour hold, which `remove_and_report_copy` tolerates (a copy that is already gone is code 2).
acquire_prune_lock() {
  try_take_lock "$1/tmp/prune.lock" "" "$prune_lock_max_age_min"
}

# Take the lock file $1 once, never waiting: made with the project lock's own helpers — the exclusive create, a stale holder's lock (`check_lock_is_stale`, over its job folders $2 and the age limit $3 in minutes, 0 = none) broken by the
# generation-numbered right to break it, then the create again. Succeeds when this process holds the lock; fails when a holder lives or another process is breaking a stale one (it looks again soon). The prune lock and the lock of a copy
# that a seed reads from (`seed_new_copy`) are taken this way.
try_take_lock() {
  local lock=$1 jobs_dir=$2 lock_max_age_min=$3 job=
  while ! create_lock_file "$lock"; do
    check_lock_is_stale && break_stale_lock && continue
    return 1
  done
  # The rights to break the lock name holders that are gone and can never hold it again: nothing needs them any more.
  rm -f "$lock".breaking.* 2> /dev/null
  return 0
}

# Give the lock file $1 back — only if it is still this process's own (a lock that was broken as stale and taken by another is not ours to remove).
release_own_lock() {
  local holder_pid holder_job
  read_lock_holder "$1"
  [ "$holder_pid" = "$$" ] && rm -f "$1"
  return 0
}

# Take the copy-removal step. A prune that finds another at it leaves the step (and says so by failing) when $2 is `skip`, or when it is `wait` and its own disk is not short (what the other one does is
# what the idle copies need); else (`wait` on a short disk, and `always`: a `clean`, which was asked for this very copy and has no disk to judge by) it waits for it, up to prune_wait_sec, and then goes on
# without the lock: it never hangs on one.
begin_copy_removal() {
  local work_dir=$1 when_busy=$2
  mkdir -p "$work_dir/tmp" 2> /dev/null
  local waited_since=$SECONDS
  until acquire_prune_lock "$work_dir"; do
    if [ "$when_busy" = skip ]; then return 1; fi
    if [ "$when_busy" = wait ] && ! check_disk_is_short "$work_dir"; then return 1; fi
    [ $((SECONDS - waited_since)) -ge "$prune_wait_sec" ] && return 0
    ( trap '' TERM; exec sleep "$prune_poll_sec" )
  done
  return 0
}

# Give the lock back — only if it is still this process's own (a prune that went on after its wait never had it).
end_copy_removal() {
  release_own_lock "$1/tmp/prune.lock"
}

# A removal that was cut off (ssh dropped, the machine slept) leaves its folder under a `.trash-<slug>-<pid>` name: the next prune finishes it — unless the pid of the one that made it still lives
# (it is at it), or the folder holds something in use (a copy that got busy as it was moved aside and could not be put back).
remove_leftover_trash() {
  local leftover
  for leftover in "$1"/p/.trash-*; do
    [ -e "$leftover" ] || continue
    finish_trash_removal "$leftover"
  done
  return 0
}

# Finish the removal of the moved-aside folder $1 (`p/.trash-<slug>-<pid>`). Returns 0 gone · 1 its remover still lives (it is at it) · 2 something in it is in use (left as it is; copy_busy_kind says what) · 3 it would not go.
finish_trash_removal() {
  local leftover=$1
  check_runner_pid_alive "${leftover##*-}" && return 1
  check_copy_dir_is_busy "$leftover" && return 2
  # The remover that was cut off may not have got to retire the copy's Simulator device. Its TMPDIR is not touched here: its number may be another copy's by now (that copy starts with an empty one).
  retire_copy_simulator "$(dirname "$(dirname "$leftover")")" "$leftover"
  remove_path_even_if_read_only "$leftover" || return 3
}

# Is $1 the moved-aside folder of project copy $2 — `p/.trash-<slug>-<pid>` with a number for the pid (another slug that starts with this one's name is not)?
check_is_trash_of_slug() {
  case ${1##*/} in
    .trash-"$2"-*) ;;
    *) return 1 ;;
  esac
  case ${1##*/.trash-"$2"-} in
    '' | *[!0-9]*) return 1 ;;
  esac
}

# Remove the path $1 (a folder, a file, a link) however read-only it is. A link goes as the link, never followed. The folders CocoaPods' xcframeworks leave read-only stop `rm`, so a tree is made writable first, and a
# read-only parent is the last resort. Succeeds when nothing is left there.
remove_path_even_if_read_only() {
  local target=$1
  [ -L "$target" ] || chmod -R u+rwX "$target" 2> /dev/null
  rm -rf "$target" 2> /dev/null
  if [ -e "$target" ] || [ -L "$target" ]; then
    chmod u+w "$(dirname "$target")" 2> /dev/null
    rm -rf "$target" 2> /dev/null
  fi
  [ ! -e "$target" ] && [ ! -L "$target" ]
}

# Remove project copy $2 (a slug) under work dir $1. Moved aside by one rename first: a submit that meets the name afterwards makes a copy of its own, and a removal that is cut off is finished by the
# next prune. The busy check that chose the copy and the rename are two steps, and a job can be prepared between them — so it is asked AGAIN of the moved folder, and a copy that turned out in use is put back.
# Returns: 0 removed · 1 would not go · 2 gone already (another prune took it) · 3 in use after all (put back when its name is still free; else left under its trash name, which is never removed while it is in use).
remove_project_copy() {
  local source="$1/p/$2" trash="$1/p/.trash-$2-$$"
  [ -e "$trash" ] && return 1
  # The index lock is held from the rename of the copy to the rename of its TMPDIR - an instant, not the removal: the copy's number is free the moment it leaves p/<slug>, and a copy that is given it must not meet the old
  # TMPDIR. The TMPDIR is removed after the lock is given back. A lock that cannot be had leaves the TMPDIR to the next copy that gets the number (it starts with an empty one); the Simulator device is retired either way.
  local is_index_lock_held=0
  acquire_index_lock "$1" && is_index_lock_held=1
  if ! mv "$source" "$trash" 2> /dev/null; then
    [ "$is_index_lock_held" -eq 1 ] && release_index_lock "$1"
    [ -e "$source" ] && return 1
    return 2
  fi
  if check_copy_dir_is_busy "$trash"; then
    if [ ! -e "$source" ]; then
      mv "$trash" "$source" 2> /dev/null
      # A `prepare` can make the folder between the test and the `mv`, which then moves the copy INTO it: out again, to where the next prune looks for trash (and where its markers are seen).
      [ -e "$source/${trash##*/}" ] && mv "$source/${trash##*/}" "$trash" 2> /dev/null
    fi
    [ "$is_index_lock_held" -eq 1 ] && release_index_lock "$1"
    return 3
  fi
  local set_aside=
  if [ "$is_index_lock_held" -eq 1 ]; then
    retire_copy_simulator "$1" "$trash" held
    set_aside_copy_tmpdir "$1" "$trash"
    set_aside=$tmpdir_set_aside
    release_index_lock "$1"
  else
    retire_copy_simulator "$1" "$trash" unlocked
  fi
  [ -z "$set_aside" ] || remove_path_even_if_read_only "$set_aside"
  remove_path_even_if_read_only "$trash" || return 1
}

# Set the TMPDIR of the copy moved aside to folder $2 aside, by the number it held (`set_aside_tmpdir`: sets tmpdir_set_aside). The index lock of work dir $1 must be held.
set_aside_copy_tmpdir() {
  local recorded
  tmpdir_set_aside=
  recorded=$(read_file "$2/index")
  case $recorded in
    '' | *[!0-9]*) return 0 ;;
  esac
  set_aside_tmpdir "$1" "$((10#$recorded))"
}

# last_freed_kb = how much the disk under $1 has gained since it had $2 KiB free (0 when it did not grow; empty when df said nothing).
set_freed_kb_since() {
  local work_dir=$1 before_kb=$2
  last_freed_kb=
  read_disk_kb "$work_dir"
  if [ -n "$before_kb" ] && [ -n "$disk_free_kb" ]; then
    last_freed_kb=$((disk_free_kb - before_kb))
    [ "$last_freed_kb" -ge 0 ] || last_freed_kb=0
  fi
}

# Print the report of a removal of project copy $2 (under work dir $1) that freed space since $3 KiB were free there: `removed=<slug> freed_kb=<n> why=<reason $4>`.
report_removed_since() {
  set_freed_kb_since "$1" "$3"
  printf 'removed=%s freed_kb=%s why=%s\n' "$2" "$last_freed_kb" "$4"
}

# Remove copy $2 for reason $3 (idle | space | clean) and say so on stdout, one line the submit shows: `removed=<slug> freed_kb=<n> why=<reason>`; a copy that would not go: `stuck=<slug>`; one that
# an earlier prune took, or that turned out in use, is not said anything of. freed_kb is the change of the disk's free space across the removal (empty when df said nothing).
# Sets last_freed_kb. Returns remove_project_copy's code.
remove_and_report_copy() {
  local work_dir=$1 copy_slug=$2 reason=$3
  local before_kb removal_code
  read_disk_kb "$work_dir"
  before_kb=$disk_free_kb
  remove_project_copy "$work_dir" "$copy_slug"
  removal_code=$?
  case $removal_code in
    0) report_removed_since "$work_dir" "$copy_slug" "$before_kb" "$reason" ;;
    1) printf 'stuck=%s\n' "$copy_slug" ;;
  esac
  return "$removal_code"
}

# Project copies unused for copy_keep_days (the runner's setting, else the default) are removed, unless in use or the copy of the job being submitted.
prune_idle_copies() {
  local work_dir=$1 keep_slug=$2 seed_slug=${3:-}
  local idle_minutes=$(($(get_copy_keep_days) * minutes_per_day))
  local used_file idle_slug
  while IFS= read -r used_file; do
    idle_slug=$(basename "$(dirname "$used_file")")
    [ "$idle_slug" = "$keep_slug" ] && continue
    # The copy a new copy's first job is about to be seeded from is kept for this submit: the next `prepare` removes it by age if nobody has used it since (what the clone holds then is shared with it: little is given back).
    [ -n "$seed_slug" ] && [ "$idle_slug" = "$seed_slug" ] && continue
    check_copy_is_busy "$work_dir" "$idle_slug" && continue
    remove_and_report_copy "$work_dir" "$idle_slug" idle || true
  done < <(find "$work_dir/p" -mindepth 2 -maxdepth 2 -name used -type f -mmin +"$idle_minutes" 2> /dev/null)
}

# While the disk is short of free space, remove the project copies that were used longest ago, one by one, until it is not — except copies in use and the copy of the job being submitted.
# Stops, with a `stopped=` line, after no_progress_stop_after removals in a row that each freed next to nothing from a copy measured bigger: the disk's free figure is not following the removals
# (a Mac's APFS keeps the space of deleted files while Time Machine local snapshots hold it), and going on would remove every copy and refuse anyway; one such removal is not enough to say so
# (a job writing to the same disk meanwhile can eat the space it freed). «In a row» counts only the removals that can say anything: a copy measured at most no_progress_freed_kb, or not measured, between two
# of them neither counts nor resets the count; a removal that freed what it should does reset it. Sets prune_stopped_without_gain for the submit's refusal.
prune_copies_for_space() {
  local work_dir=$1 keep_slug=$2 seed_slug=${3:-}
  local used_file lru_slug size_kb removal_code no_gain_removals=0 is_shared=0 is_seed_source_left=0
  prune_stopped_without_gain=0
  while IFS= read -r used_file; do
    check_disk_is_short "$work_dir" || break
    lru_slug=$(basename "$(dirname "$used_file")")
    [ "$lru_slug" = "$keep_slug" ] && continue
    # The copy the submitted job's first run is seeded from goes last, if the others are not enough: a new copy that is cloned from it costs next to nothing, one that installs from scratch costs all of it again.
    if [ -n "$seed_slug" ] && [ "$lru_slug" = "$seed_slug" ]; then
      is_seed_source_left=1
      continue
    fi
    check_copy_is_busy "$work_dir" "$lru_slug" && continue
    size_kb=$(read_file "$work_dir/p/$lru_slug/size-kb")
    # Asked BEFORE the removal: the marks go with the copy.
    is_shared=0
    check_copy_shares_blocks "$work_dir" "$lru_slug" && is_shared=1
    remove_and_report_copy "$work_dir" "$lru_slug" space
    removal_code=$?
    [ "$removal_code" -eq 0 ] || continue
    # A copy that shares its blocks with a clone frees only what is its alone while `du` counts them all: what it gave back says nothing about whether the disk follows — like a copy that was never measured, it neither counts nor resets.
    [ "$is_shared" -eq 0 ] || continue
    # Only a copy measured bigger than the threshold says anything about whether the disk follows: one too small or never measured leaves the count as it is (an LRU order of big, small, big, small
    # must not hide a disk that keeps every big copy's space); a removal that freed what it should resets it.
    case "$size_kb:$last_freed_kb" in
      *[!0-9:]* | : | :* | *:) continue ;;
    esac
    [ "$size_kb" -gt "$no_progress_freed_kb" ] || continue
    if [ "$last_freed_kb" -ge "$no_progress_freed_kb" ]; then
      no_gain_removals=0
      continue
    fi
    no_gain_removals=$((no_gain_removals + 1))
    if [ "$no_gain_removals" -ge "$no_progress_stop_after" ]; then
      printf 'stopped=%s freed_kb=%s size_kb=%s\n' "$lru_slug" "$last_freed_kb" "$size_kb"
      prune_stopped_without_gain=1
      break
    fi
  done < <(ls -1tr "$work_dir"/p/*/used 2> /dev/null)
  if [ "$is_seed_source_left" -eq 1 ] && [ "$prune_stopped_without_gain" -eq 0 ] && check_disk_is_short "$work_dir" && ! check_copy_is_busy "$work_dir" "$seed_slug"; then
    remove_and_report_copy "$work_dir" "$seed_slug" space || true
  fi
}

# KiB project copy $2 (a slug, under work dir $1) takes, per mode $3: `written` = the figure `measure-copies` wrote into the copy (size-kb), whatever its age, and failure when there is none (never a `du`);
# `current` = that figure unless the copy was used after it was written (then, and when there is none, measured now with `du -sk` and written down — a copy is measured again only when it was used,
# not by the clock: a `du` over millions of files is not something to repeat hourly for copies nobody touched). Fails when the copy cannot be measured.
read_copy_size_kb() {
  local size_file="$1/p/$2/size-kb" size_kb=
  if [ -f "$size_file" ] && { [ "$3" = written ] || ! [ "$1/p/$2/used" -nt "$size_file" ]; }; then
    size_kb=$(read_file "$size_file")
  fi
  case $size_kb in
    '' | *[!0-9]*)
      [ "$3" = written ] && return 1
      size_kb=$(du -sk "$1/p/$2" 2> /dev/null | awk '{ print $1 }')
      case $size_kb in '' | *[!0-9]*) return 1 ;; esac
      # The copy's TMPDIR (`t/<n>`, outside the copy's folder) belongs to its figure: it is removed with the copy, and it is where a copy in daily use piles up caches.
      local tmp_number tmp_kb
      tmp_number=$(read_file "$1/p/$2/index")
      case $tmp_number in
        '' | *[!0-9]*) ;;
        *)
          tmp_kb=$(du -sk "$1/t/$((10#$tmp_number))" 2> /dev/null | awk '{ print $1 }')
          case $tmp_kb in '' | *[!0-9]*) ;; *) size_kb=$((size_kb + tmp_kb)) ;; esac
          ;;
      esac
      write_copy_size_kb "$size_file" "$size_kb"
      ;;
  esac
  printf '%s\n' "$size_kb"
}

# `5 GB` / `41 GB` / `0.4 GB` for KiB $1 (the words `formatGigabytes` in probe.ts uses).
format_kb_as_gb() {
  awk -v kb="$1" 'BEGIN { g = kb / 1048576; if (g >= 10) printf "%d GB", g + 0.5; else printf "%g GB", int(g * 10 + 0.5) / 10 }'
}

# The submit's refusal when the disk is still short after the prune: free, needed, the biggest copies, the way out. One line on stderr, exit low_disk_exit_code. It never measures anything (a `du` of
# copies of tens of GB would make the refusal that is meant to come at once take minutes): it names the copies whose size was written down and counts the others.
refuse_when_disk_is_short() {
  check_disk_is_short "$work" || return 0
  # This submit goes no further: take back what `prepare` made for it (a project that has nothing else in it, its first submit, goes away with it).
  rm -rf "$jd" "$stage"
  rmdir "$proj/stage" "$jobs_dir" "$tree" 2> /dev/null
  [ -z "$(ls -A "$proj" 2> /dev/null | grep -v -x -e used -e size-kb)" ] && rm -rf "$proj"
  # Only a refusal needs fresh sizes (it names the biggest copies; the walk is detached, so that the next submit has them): a submit that goes on does not start a walk over its neighbours' trees. Started only now, with this submit's copy
  # taken back: the walk outlives this call and writes `size-kb` into every copy it finds — into the folder this refusal was removing, it would leave a copy that nothing knows (no `used`: no prune ever takes it) behind.
  start_detached_run "$work" measure-copies
  local copy_dir copy_slug size_kb sizes= listing= copies=0 unmeasured=0 seed_groups= copy_group is_listing_cloned=0
  for copy_dir in "$work"/p/*/; do
    [ -d "$copy_dir" ] || continue
    copies=$((copies + 1))
    copy_slug=$(basename "$copy_dir")
    copy_group=$(get_copy_seed_group "$work" "$copy_slug")
    [ -z "$copy_group" ] || seed_groups="$seed_groups$copy_group"$'\n'
    if size_kb=$(read_copy_size_kb "$work" "$copy_slug" written); then
      sizes="$sizes$size_kb $copy_slug"$'\n'
    else
      unmeasured=$((unmeasured + 1))
    fi
  done
  while read -r size_kb copy_slug; do
    listing="${listing:+$listing, }$copy_slug $(format_kb_as_gb "$size_kb")"
    # A clone's figure counts the blocks it shares with its source in full (`du` cannot see them shared): removing one gives back less than it says. Only the copies the line NAMES are asked.
    copy_group=$(get_copy_seed_group "$work" "$copy_slug")
    [ -n "$copy_group" ] && check_group_is_shared "$seed_groups" "$copy_group" && is_listing_cloned=1
  done < <(printf '%s' "$sizes" | sort -rn | head -n "$refusal_copy_count")
  local advice="there is no project copy here to free: the disk is full of other files"
  if [ "$copies" -gt 0 ]; then
    advice="free space with \`charness runners clean <copy name>\` on the copies of project folders whose last task is closed (\`charness runners\` shows what they take)"
    local listing_notes=
    [ "$unmeasured" -gt 0 ] && listing_notes="and $unmeasured not measured yet"
    [ "$is_listing_cloned" -eq 1 ] && listing_notes="${listing_notes:+$listing_notes; }clones counted in full"
    [ -n "$listing_notes" ] && listing_notes=" ($listing_notes)"
    [ -n "$listing" ] && advice="biggest project copies: $listing$listing_notes; $advice"
    [ -z "$listing" ] && advice="$copies project copies, their sizes are still being measured; $advice"
    [ "$prune_stopped_without_gain" -eq 1 ] && advice="$advice. Removing copies did not give their space back (on a Mac: APFS local snapshots or purgeable space; anywhere: jobs writing meanwhile, see docs/remote-run.md)"
  fi
  printf 'remote-run-runner: only %s free on the work disk, the runner needs %s; %s\n' "$(format_kb_as_gb "$disk_free_kb")" "$(format_kb_as_gb "$min_free_kb")" "$advice" >&2
  exit "$low_disk_exit_code"
}

get_script_path() {
  printf '%s\n' "$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
}

# Run subcommand $2 of this script on work dir $1 detached (output and input away, so an ssh call that started it returns), unless a run of it is still going. The walks of the disk (measure, prune, sweep, simulators) run
# `nice -n 19`: they are heavy and give way to the jobs. `settle-queue` does not: it is a few reads and Pueue questions that a stashed job waits for, and at 19 the jobs it serves starve it for as long as they want the CPU
# (measured on 2 cores held by 8 busy loops: the probe's net had not enqueued the stashed job after 69 s and 105 s in two runs; with the priority of its caller the same test passed in 19 s).
start_detached_run() {
  local work_dir=$1 subcommand=$2
  local pid_file="$work_dir/tmp/$subcommand.pid" running_pid niceness=19
  mkdir -p "$work_dir/tmp" 2> /dev/null
  running_pid=$(read_file "$pid_file")
  check_runner_pid_alive "$running_pid" && return 0
  [ "$subcommand" = settle-queue ] && niceness=0
  ( nice -n "$niceness" bash "$(get_script_path)" "$subcommand" "$work_dir" > /dev/null 2>&1 < /dev/null & echo "$!" > "$pid_file" )
}

# The scheduling safety net, run detached by a probe (`start_detached_run`): see `enqueue_idle_stashed`.
cmd_settle_queue() {
  enqueue_idle_stashed "$1"
}

# Write down the size of every project copy whose figure is missing, or was written before the copy was last used (`du` of a copy of tens of GB takes long: this runs detached).
cmd_measure_copies() {
  local work_dir=$1 copy_dir copy_slug
  for copy_dir in "$work_dir"/p/*/; do
    [ -d "$copy_dir" ] || continue
    copy_slug=$(basename "$copy_dir")
    # A copy in use is measured after its job ends: its figure would be wrong as soon as the build writes, and the walk would compete with the build for the disk. Unless it has no figure at all: a refusal on a short disk
    # names the copies it can by their figures, and the copies left then are the ones in use — one walk each, ever, keeps that promise.
    if check_copy_is_busy "$work_dir" "$copy_slug" && read_copy_size_kb "$work_dir" "$copy_slug" written > /dev/null; then
      continue
    fi
    read_copy_size_kb "$work_dir" "$copy_slug" current > /dev/null
  done
}

# A probe of a VIEW of the runners on a Mac whose iOS works starts `simctl-cleanup` detached, unless it ran in the last simctl_cleanup_interval_hours (the stamp `$work/simctl-cleanup.at`). The stamp is touched HERE, before the start,
# so two views a second apart (the CLI and the bot's /runners) cannot both pass the check; the run touches it again when it starts, and a run that hangs or dies is not started again at every probe.
start_simctl_cleanup_if_due() {
  # An always-on Mac does all its iOS work in the login session's agent, and the cleanup would run in the service's own session — whose CoreSimulator is not known to see the same devices and runtimes. Not there until it goes
  # through the agent.
  gui_session_expected && return 0
  local stamp="$work/simctl-cleanup.at"
  if [ -f "$stamp" ] && [ -z "$(find "$stamp" -maxdepth 0 -mmin +"$((simctl_cleanup_interval_hours * 60))" 2> /dev/null)" ]; then
    return 0
  fi
  touch "$stamp"
  start_detached_run "$work" simctl-cleanup
}

# Run "$@" with at most $1 seconds to finish (a watchdog: there is no `timeout(1)` on a Mac), its stdin from /dev/null; its stdout and stderr are the call's own (redirect the call). Returns its exit code (137 when the
# watchdog killed it). The probe's steps and the simulator cleanup are both bounded by it.
run_bounded() {
  local limit_sec=$1
  shift
  "$@" < /dev/null &
  local command_pid=$!
  ( sleep "$limit_sec"; kill -9 "$command_pid" ) > /dev/null 2>&1 &
  local watchdog_pid=$!
  local command_code
  wait "$command_pid" 2> /dev/null
  command_code=$?
  # KILL, not TERM: a caller that ignores TERM (the Simulator shutdown step does, `cmd_ios_device_shutdown`) hands that to the watchdog, whose subshell would then sleep out the whole limit - holding the caller's pipes, and
  # firing a `kill -9` at a pid that may be another process's by then. Quietly: the shell would report the killed watchdog («Killed: 9») in the output of whoever called this.
  stop_background_job "$watchdog_pid" KILL
  return "$command_code"
}

# `xcrun simctl delete unavailable`: the simulators whose runtime is gone (an Xcode that was updated or an old runtime that was removed leave them behind: 17 MB each, but their apps' data is 2-10 GB). Nothing else is deleted — no
# erase, no device of an installed runtime, no runtime. It is asked ONLY when `simctl list runtimes available` shows at least one runtime in this very session: a CoreSimulator that sees no runtime (the System session of a
# LaunchDaemon, a half-started service) calls EVERY device «unavailable», and the call would delete them all with their app data. Both calls are bounded (a watchdog); what they said is in `$work/simctl-cleanup.log`.
# Sets simctl_runtime_list_code (the exit code of `xcrun simctl list runtimes available`, bounded) and simctl_runtime_count (the runtimes it lists); what simctl said is appended to file $2 when given. A CoreSimulator that sees
# no runtime (the System session of a LaunchDaemon, a service that has only just started, an Xcode or a runtime being installed) calls EVERY device «unavailable»: nothing may be judged gone, deleted or made on its word.
count_visible_simulator_runtimes() {
  local work_dir=$1 log=${2:-}
  local runtimes_file="$work_dir/tmp/simctl-runtimes.$$"
  mkdir -p "$work_dir/tmp"
  : > "$runtimes_file"
  run_bounded "$simctl_list_sec" xcrun simctl list runtimes available >> "$runtimes_file" 2>&1
  simctl_runtime_list_code=$?
  [ -z "$log" ] || cat "$runtimes_file" >> "$log"
  simctl_runtime_count=$(grep -c '^[A-Za-z][A-Za-z]* [0-9]' "$runtimes_file")
  rm -f "$runtimes_file"
}

cmd_simctl_cleanup() {
  local work_dir=$1
  local log="$work_dir/simctl-cleanup.log"
  touch "$work_dir/simctl-cleanup.at"
  command -v xcrun > /dev/null 2>&1 || return 0
  echo "$(date '+%Y-%m-%d %H:%M:%S') xcrun simctl list runtimes available" > "$log"
  count_visible_simulator_runtimes "$work_dir" "$log"
  if [ "$simctl_runtime_list_code" -ne 0 ] || [ "${simctl_runtime_count:-0}" -eq 0 ]; then
    echo "refused: this session sees no Simulator runtime (simctl exit $simctl_runtime_list_code), so every device would read «unavailable» — nothing was deleted" >> "$log"
    return 0
  fi
  echo "$(date '+%Y-%m-%d %H:%M:%S') xcrun simctl delete unavailable" >> "$log"
  run_bounded "$simctl_cleanup_sec" xcrun simctl delete unavailable >> "$log" 2>&1
  echo "exit $?" >> "$log"
  return 0
}

# ─────────────────────────── a job's own Simulator device ───────────────────────────

# Is $1 the shape of a Simulator device's UDID (8-4-4-4-12 hex digits)? Whatever comes from a file or from simctl is checked before it names a device.
check_is_udid() {
  case $1 in
    [0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]-[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]-[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]-[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]-[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]) return 0 ;;
  esac
  return 1
}

# The Simulator device of the project copy in folder $2 (`p/<slug>`, or `p/.trash-<slug>-<pid>` once moved aside) goes onto the retired list of work dir $1 when the copy goes (`<work>/ios-devices-retired`, one
# `<udid> <slug>` per line, no UDID twice): the device is deleted by the next `ios-device` step — which runs in the session that can see it, an always-on Mac's daemon is not that session — and only while its name is
# still `charness-<slug>`: a record that pointed at another copy's device never costs that copy its device.
retire_copy_simulator() {
  local retired_file="$1/ios-devices-retired" udid mode=${3:-take} is_taken=0 owner
  udid=$(read_file "$2/ios-simulator")
  check_is_udid "$udid" || return 0
  owner=$(basename "$2")
  case $owner in .trash-*) owner=${owner#.trash-}; owner=${owner%-*} ;; esac
  # The list is rewritten under the index lock (`delete_retired_simulators`), so it is appended to under it too: a line added between that rewrite's read and its `mv` would be lost, and the device with its app data never deleted.
  # $3: `take` (the default: take the lock for the append), `held` (the caller holds it), `unlocked` (the caller could not get it: appended without — rare, and a lost line costs a device left behind, not a failure).
  [ "$mode" = take ] && acquire_index_lock "$1" && is_taken=1
  grep -q "^$udid\( \|\$\)" "$retired_file" 2> /dev/null || printf '%s %s\n' "$udid" "$owner" >> "$retired_file"
  [ "$is_taken" -eq 1 ] && release_index_lock "$1"
  return 0
}

# Delete the devices of the retired list ($1 = work dir) that this runner made: the device must be listed, and its name must be `charness-<slug>` of the copy the line names (a line of an older runner, a UDID alone:
# any name that starts with ios_device_prefix) — a device of the operator's, or of another copy, is never touched, whatever the list says. A line whose device is gone, or is not that copy's, is dropped; one whose deletion
# failed stays for the next time. Silent when simctl cannot list devices (the list stays as it is).
delete_retired_simulators() {
  local work_dir=$1
  local retired_file="$work_dir/ios-devices-retired"
  [ -s "$retired_file" ] || return 0
  local all_file="$work_dir/tmp/ios-devices-all.$$" done_file="$work_dir/tmp/ios-devices-done.$$"
  mkdir -p "$work_dir/tmp" 2> /dev/null
  : > "$done_file"
  if ! run_bounded "$ios_device_list_sec" xcrun simctl list devices > "$all_file" 2>&1; then
    rm -f "$all_file" "$done_file"
    return 0
  fi
  local line udid owner device_name owned_name
  while IFS= read -r line || [ -n "$line" ]; do
    udid=${line%% *}
    owner=
    [ "$udid" = "$line" ] || owner=${line#* }
    if ! check_is_udid "$udid"; then
      printf '%s\n' "$line" >> "$done_file"
      continue
    fi
    device_name=$(read_listed_device_name "$all_file" "$udid")
    owned_name="$ios_device_prefix*"
    [ -z "$owner" ] || owned_name="$ios_device_prefix$owner"
    # Unquoted on purpose: an old line's pattern is a glob; a copy's name holds no glob character (check_name).
    case $device_name in
      '') printf '%s\n' "$line" >> "$done_file" ;;
      $owned_name)
        if run_bounded "$ios_device_delete_sec" xcrun simctl delete "$udid" > /dev/null 2>&1; then
          say "deleted the simulator $device_name ($udid) of a project copy that was removed"
          printf '%s\n' "$line" >> "$done_file"
        else
          say "the simulator $device_name ($udid) of a removed project copy could not be deleted now; it is tried again at the next job that needs iOS"
        fi
        ;;
      *) printf '%s\n' "$line" >> "$done_file" ;;
    esac
  done < "$retired_file"
  # The list is rewritten under the index lock, from what it holds NOW: a copy removed meanwhile appends to it under the same lock.
  if [ -s "$done_file" ] && acquire_index_lock "$work_dir"; then
    { grep -vxF -f "$done_file" "$retired_file" || true; } > "$retired_file.tmp.$$"
    mv "$retired_file.tmp.$$" "$retired_file"
    release_index_lock "$work_dir"
  fi
  rm -f "$all_file" "$done_file" "$retired_file.tmp.$$"
  return 0
}

# The last line of file $1 that is a UDID, or nothing.
read_last_udid_line() {
  local line found=
  while IFS= read -r line || [ -n "$line" ]; do
    check_is_udid "$line" && found=$line
  done < "$1"
  printf '%s' "$found"
}

# ─────────────────────────── a simulator's health (Xcode 27's runtime remount) ───────────────────────────

# The processes of this account, one `pid ppid <start: 5 words> args` per line, whole command lines, the start as `ps -o lstart` gives it (with the pid, a process's identity: a pid is handed out again). A separate
# function, so a unit case can hand in a table of its own; bounded, as every `ps` here (Apple's retries a transient error after a sleep).
list_user_processes() {
  run_bounded "$ps_call_sec" ps -ww -U "$(id -un)" -o pid= -o ppid= -o lstart= -o args= 2> /dev/null
}

# The folder that holds the apps installed on Simulator device $1 under this account's own device set.
get_device_apps_folder() {
  printf '%s/Library/Developer/CoreSimulator/Devices/%s/data/Containers/Bundle/Application/' "$HOME" "$1"
}

# Of a process table on stdin (`list_user_processes`), the apps of Simulator device $1: one `pid ppid <start: 5 words>` line per process whose PROGRAM (the first word of its command line) lies in an app container of
# that device — `<home>/Library/Developer/CoreSimulator/Devices/<udid>/data/Containers/Bundle/Application/<container>/…`, anchored at the start, the container folder existing. Never by an app's name, so no other device,
# no mirrored folder elsewhere and nothing else of the Mac is named; a process that only mentions the folder in its arguments (a `tail -F` of a log there) is not one.
filter_device_apps() {
  check_is_udid "$1" || return 0
  local apps pid ppid s1 s2 s3 s4 s5 container
  apps=$(get_device_apps_folder "$1")
  awk -v apps="$apps" -v self="$$" '
    $1 != self && substr($8, 1, length(apps)) == apps {
      rest = substr($8, length(apps) + 1)
      container = rest
      sub(/\/.*$/, "", container)
      if (container != "" && container != rest && container !~ /^\.\.?$/) print $1, $2, $3, $4, $5, $6, $7, container
    }' | while read -r pid ppid s1 s2 s3 s4 s5 container; do
    [ -d "$apps$container" ] && printf '%s %s %s %s %s %s %s\n' "$pid" "$ppid" "$s1" "$s2" "$s3" "$s4" "$s5"
  done
}

list_device_app_processes() {
  list_user_processes | filter_device_apps "$1"
}

# Of the `pid <start: 5 words>` lines $1, the pids whose process still runs with that very start, one per line — asked of those pids alone (`ps -p`), not of the whole account. A zombie (ended, not reaped yet) runs no more.
select_live_processes() {
  local pids
  pids=$(printf '%s\n' "$1" | awk 'NF >= 6 { printf "%s%s", separator, $1; separator = "," }')
  [ -n "$pids" ] || return 0
  { printf '%s\n--\n' "$1"; run_bounded "$ps_call_sec" ps -o pid= -o stat= -o lstart= -p "$pids" 2> /dev/null; } | awk '
    $0 == "--" { listed = 1; next }
    !listed { start[$1] = $2 " " $3 " " $4 " " $5 " " $6; next }
    ($1 in start) && $2 !~ /^Z/ && start[$1] == $3 " " $4 " " $5 " " $6 " " $7 { print $1 }'
}

# End what Simulator device $1 left running: the apps of a simulator that died under them (a runtime remount, 2026-12-16: the app ran on as a child of launchd at 900 % CPU for an hour, which `simctl shutdown` cannot reach —
# the device's launchd_sim is gone). The apps found now (`filter_device_apps`) get a TERM; those same processes — same pid AND same start, looked at by pid alone — that are still there after leftover_kill_grace_sec get a
# KILL. A process that appeared meanwhile is never signalled. Run after the device's shutdown and before its boot, on the job's own pinned device (one job of a project copy at a time), so nothing it ends is anyone else's.
end_device_leftover_processes() {
  local udid=$1 recipients pids survivors started=$SECONDS
  recipients=$(list_device_app_processes "$udid" | awk '{ print $1, $3, $4, $5, $6, $7 }')
  [ -n "$recipients" ] || return 0
  pids=$(printf '%s\n' "$recipients" | awk '{ print $1 }' | tr '\n' ' ')
  say "ending what the simulator $udid left running: process ${pids% }"
  # Unquoted on purpose: one word per pid.
  kill -TERM $pids 2> /dev/null
  while [ $((SECONDS - started)) -lt "$leftover_kill_grace_sec" ]; do
    [ -n "$(select_live_processes "$recipients")" ] || return 0
    nap 0.2
  done
  survivors=$(select_live_processes "$recipients" | tr '\n' ' ')
  [ -n "${survivors// /}" ] || return 0
  say "process ${survivors% } of the simulator $udid did not end on TERM: killed"
  kill -KILL $survivors 2> /dev/null
  return 0
}

# Is process $1 a Simulator's launchd_sim in the process table on stdin? Prints its start (5 words) when it is. A launchd_sim's own program lies in the runtime's folder, whose name holds spaces («iOS 27.1.simruntime»), so it
# is told by its command line naming `…/launchd_sim`, not by its first word.
read_launchd_sim_start() {
  awk -v pid="$1" '$1 == pid { command = ""; for (field = 8; field <= NF; field++) command = command " " $field; if (command ~ /\/launchd_sim( |$)/) print $3, $4, $5, $6, $7; exit }'
}

# One look at the job's simulator while its command runs: UDID $1 and the runtime root it was booted from, $2 (`p/<slug>/ios-simulator-root`; empty when the boot step could not tell). Two signs, each counted in looks
# in a row:
# - the runtime root gone (simulator_root_missing_looks): Apple's known issue 191574717 unmounts it under the running device, which then dies.
# - ONE app instance of the device, tracked from a look that saw it as a child of a verified launchd_sim (tracked_app / tracked_parent: pid and start), still there with that launchd_sim gone and launchd as its parent
#   (simulator_orphan_looks). The tracking starts over when the app is gone or replaced, when it is reparented to anything but launchd, or when another app of the device runs under a live launchd_sim (the device is up
#   again: a job that rebooted it). An app with launchd as its parent that was never seen under its simulator is only said once in the log (simulator_suspicion_said) — never a reason to stop the job.
# Sets simulator_lost_reason and returns 0 when a sign has held for its number of looks; 1 otherwise. A job that shuts its own device down (a cold-start test) shows neither sign for long: the runtime stays mounted, and
# the apps end with their launchd_sim.
look_at_job_simulator() {
  local udid=$1 root=$2 table apps line pid ppid start parent_start orphan_ppid live_parented=
  simulator_lost_reason=
  if [ -n "$root" ] && [ ! -d "$root" ]; then
    simulator_root_missing_looks=$((simulator_root_missing_looks + 1))
  else
    simulator_root_missing_looks=0
  fi
  table=$(list_user_processes)
  apps=$(printf '%s\n' "$table" | filter_device_apps "$udid")
  # An app of the device under a live launchd_sim of this very table (pid, its start, the parent's pid and start): a device that is up.
  while read -r pid ppid start; do
    [ -n "$pid" ] && [ "$ppid" != 1 ] || continue
    parent_start=$(printf '%s\n' "$table" | read_launchd_sim_start "$ppid")
    [ -n "$parent_start" ] || continue
    live_parented="$pid $start|$ppid $parent_start"
    [ "$pid $start" = "$tracked_app" ] && break
  done <<EOF
$(printf '%s\n' "$apps" | awk 'NF >= 7 { print $1, $2, $3 " " $4 " " $5 " " $6 " " $7 }')
EOF
  if [ -n "$tracked_app" ]; then
    line=$(printf '%s\n' "$apps" | awk -v pid="${tracked_app%% *}" -v start="${tracked_app#* }" '$1 == pid && $3 " " $4 " " $5 " " $6 " " $7 == start { print; exit }')
    if [ -z "$line" ]; then
      # The tracked app is gone or its pid is someone else's now: start over.
      tracked_app=
      tracked_parent=
      simulator_orphan_looks=0
    elif [ -n "$(printf '%s\n' "$table" | read_launchd_sim_start "${tracked_parent%% *}" | awk -v start="${tracked_parent#* }" '$0 == start')" ]; then
      simulator_orphan_looks=0
    else
      orphan_ppid=$(printf '%s\n' "$line" | awk '{ print $2 }')
      if [ "$orphan_ppid" = 1 ] && [ -z "$live_parented" ]; then
        simulator_orphan_looks=$((simulator_orphan_looks + 1))
      else
        # Reparented to something else, or the device is up again under another launchd_sim: no sign.
        tracked_app=
        tracked_parent=
        simulator_orphan_looks=0
      fi
    fi
  fi
  if [ -z "$tracked_app" ] && [ -n "$live_parented" ]; then
    tracked_app=${live_parented%%|*}
    tracked_parent=${live_parented#*|}
  fi
  if [ "$simulator_suspicion_said" -eq 0 ] && [ "$simulator_orphan_looks" -eq 0 ] && [ -n "$(printf '%s\n' "$apps" | awk '$2 == 1 { print; exit }')" ]; then
    say "an app of the simulator $udid runs with launchd as its parent (process $(printf '%s\n' "$apps" | awk '$2 == 1 { print $1; exit }')), but it was not seen leaving a live simulator: the job is not stopped for it"
    simulator_suspicion_said=1
  fi
  if [ "$simulator_root_missing_looks" -ge "$simulator_lost_root_looks" ]; then
    simulator_lost_reason="the iOS runtime it was booted from is no longer mounted ($root)"
    return 0
  fi
  if [ "$simulator_orphan_looks" -ge "$simulator_lost_orphan_looks" ]; then
    simulator_lost_reason="its launchd_sim (process ${tracked_parent%% *}) is gone and its app (process ${tracked_app%% *}) has run on alone for $simulator_orphan_looks looks"
    return 0
  fi
  return 1
}

# Has the job asked its watch to stop (`stop_simulator_watch`)?
check_simulator_watch_stopped() {
  [ -f "$jd/simulator-watch.stop" ]
}

# The processes of the job's COMMAND step (its pid in `$jd/step.pid`, written by `run_step`), as pids: the step and its descendants, and whatever of the job's process group launchd took over (a background process whose
# parent ended). Never the job script ($1, the group's leader), its watchdog, its caffeinate, nor the watch ($2) and what it runs: they are children of the job script, not of the step.
list_job_command_processes() {
  local step_pid
  step_pid=$(read_file "$jd/step.pid")
  case $step_pid in '' | *[!0-9]*) return 0 ;; esac
  run_bounded "$ps_call_sec" ps -A -o pid= -o ppid= -o pgid= 2> /dev/null | awk -v group="$1" -v step="$step_pid" -v watch="$2" '
    { parent[$1] = $2; process_group[$1] = $3 }
    END {
      for (pid in process_group) {
        if (pid == group || pid == watch) continue
        is_step = 0
        ancestor = pid
        for (depth = 0; depth < 64 && ancestor != "" && ancestor > 1; depth++) {
          if (ancestor == step) { is_step = 1; break }
          if (ancestor == watch || ancestor == group) break
          ancestor = parent[ancestor]
        }
        if (is_step || (process_group[pid] == group && parent[pid] == 1)) print pid
      }
    }'
}

# The job's simulator is lost (simulator_lost_reason): the job is stopped now, not after every test has waited out its own timeout for an app that no longer answers (on 2026-12-16 that was 40 minutes, with a job slot held).
# The reason is written down first (`simulator-lost`, `failed-step`: the job ends with 125 and says so), then the group gets TERM: the job script ends its command and goes through `finish_job` — its device shut down and
# its leftover apps ended under its own lock. A command that ignores the TERM: on the login-session path the agent ends its step's group itself (TERM, KILL after its own grace), so nothing more is done here; on the
# daemon path the command's own processes (`list_job_command_processes`) get a KILL after kill_grace_sec, and the job script still finishes the usual way. Only a job script that is itself stuck after another grace is
# SIGKILLed as a timeout's would be (its result is still 125). A stop asked for meanwhile ($1's watch is told to stop: the job is finishing) ends this at once.
end_job_for_lost_simulator() {
  local udid=$1 owner=$2 watch=$3 task started=$SECONDS command_pids grace_sec=$kill_grace_sec
  check_simulator_watch_stopped && return 0
  [ "$(read_file "$jd/phase")" = running ] || return 0
  printf '%s\n' "$simulator_lost_reason" > "$jd/simulator-lost"
  echo simulator > "$jd/failed-step"
  say "the iOS Simulator of this job ($udid) was lost: $simulator_lost_reason. That is consistent with Xcode's known issue 191574717 (a runtime remounted under a running simulator); the tests would only wait for an app that no longer answers, so the job is stopped now - run it again"
  task=$(read_file "$jd/task-id")
  signal_job_group TERM || kill_pueue_task_of_job "$task"
  # The agent's own grace starts when it reads the kill, a moment after this TERM: it is given its grace twice over.
  gui_step_uses_agent && grace_sec=$((kill_grace_sec * 2 + simulator_shutdown_slack_sec))
  while [ "$(read_file "$jd/phase")" = running ] && [ $((SECONDS - started)) -lt "$grace_sec" ]; do
    check_simulator_watch_stopped && return 0
    sleep 0.5
  done
  [ "$(read_file "$jd/phase")" = running ] || return 0
  check_simulator_watch_stopped && return 0
  gui_step_uses_agent && return 0
  command_pids=$(list_job_command_processes "$owner" "$watch" | tr '\n' ' ')
  if [ -n "${command_pids// /}" ]; then
    say "the command ignored the TERM: killing its processes (${command_pids% }); the job finishes as usual"
    kill -KILL $command_pids 2> /dev/null
  fi
  started=$SECONDS
  while [ "$(read_file "$jd/phase")" = running ] && [ $((SECONDS - started)) -lt "$kill_grace_sec" ]; do
    check_simulator_watch_stopped && return 0
    sleep 0.5
  done
  if [ "$(read_file "$jd/phase")" = running ] && [ ! -f "$jd/exit" ] && ! check_simulator_watch_stopped; then
    hard_kill_job "$task"
  fi
}

# The watch over the job's simulator ($1 = UDID, $2 = runtime root, $3 = the job script's pid) while its command runs: a look every simulator_watch_sec, for as long as the job is in phase `running`, its script lives and
# it was not told to stop (`$jd/simulator-watch.stop`, looked at every 0.2 s and again right before it acts). It runs in the job's own session (on an always-on Mac the System session, whose CoreSimulator may not even
# see the device): `ps` and the mount are the same from every session, `simctl` is not.
watch_job_simulator() {
  local udid=$1 root=$2 owner=$3 watch waited
  watch=$(read_file "$jd/simulator-watch.pid")
  simulator_root_missing_looks=0
  simulator_orphan_looks=0
  simulator_suspicion_said=0
  tracked_app=
  tracked_parent=
  while :; do
    waited=0
    # A fifth of a second at a time: the job's end waits for the watch to see its stop, and a `sleep` the watch leaves behind when it is KILLed outlives it by no more.
    while [ "$waited" -lt $((simulator_watch_sec * 5)) ]; do
      check_simulator_watch_stopped && return 0
      kill -0 "$owner" 2> /dev/null || return 0
      sleep 0.2
      waited=$((waited + 1))
    done
    check_simulator_watch_stopped && return 0
    kill -0 "$owner" 2> /dev/null || return 0
    [ "$(read_file "$jd/phase")" = running ] || return 0
    if look_at_job_simulator "$udid" "$root"; then
      end_job_for_lost_simulator "$udid" "$owner" "$watch"
      return 0
    fi
  done
}

# Start the watch for a job that has its own simulator (ios_udid); its pid is in simulator_watch_pid and `$jd/simulator-watch.pid`. Deaf to TERM: the job's TERM is for the command.
start_simulator_watch() {
  simulator_watch_pid=
  [ -n "${ios_udid:-}" ] || return 0
  local root owner=$$
  root=$(read_file "$proj/ios-simulator-root")
  rm -f "$jd/simulator-watch.stop" "$jd/simulator-watch.done"
  (
    trap '' TERM INT HUP
    watch_job_simulator "$ios_udid" "$root" "$owner"
    : > "$jd/simulator-watch.done"
  ) &
  simulator_watch_pid=$!
  printf '%s\n' "$simulator_watch_pid" > "$jd/simulator-watch.pid"
}

# Is process $1 alive and no zombie (a child that ended but was not reaped yet still answers `kill -0`)?
check_process_runs() {
  local state
  state=$(run_bounded "$ps_call_sec" ps -o stat= -p "$1" 2> /dev/null | tr -d ' ')
  [ -n "$state" ] && [ "${state#Z}" = "$state" ]
}

# Stop the watch and wait for it: it is told to stop (it looks every 0.2 s) and given simulator_watch_stop_sec to say it ended (`$jd/simulator-watch.done`, its last act); only a watch that did not, and is still this
# script's child, gets a KILL; then it is reaped (`wait`, its report thrown away). Called first thing in `finish_job`, so the watch never judges a job whose command is over and is gone before the device is shut down.
stop_simulator_watch() {
  [ -n "${simulator_watch_pid:-}" ] || return 0
  local pid=$simulator_watch_pid started=$SECONDS
  simulator_watch_pid=
  : > "$jd/simulator-watch.stop"
  while [ ! -f "$jd/simulator-watch.done" ] && [ $((SECONDS - started)) -lt "$simulator_watch_stop_sec" ]; do
    nap 0.05
  done
  if [ ! -f "$jd/simulator-watch.done" ] && check_process_runs "$pid" && [ "$(run_bounded "$ps_call_sec" ps -o ppid= -p "$pid" 2> /dev/null | tr -d ' ')" = "$$" ]; then
    kill -KILL "$pid" 2> /dev/null
  fi
  { wait "$pid"; } 2> /dev/null
  return 0
}

# The time the system started, in seconds since the epoch (a Mac's `kern.boottime`: `{ sec = 1765922280, usec = 0 } …`); nothing elsewhere or when it cannot be read.
read_system_boot_epoch() {
  [ "$(uname -s)" = Darwin ] || return 0
  sysctl -n kern.boottime 2> /dev/null | sed -n 's/^[^0-9]*sec = \([0-9][0-9]*\).*/\1/p' | head -n 1
}

# The runtimes of `xcrun simctl runtime list -j` (file $1), one `<runtime identifier> TAB <state> TAB <mount path>` per line (`-` for a missing field); only those of runtime $2 when it is given. The JSON is read line by
# line (one key per line, as simctl prints it; no jq on a stock Mac before 15): the fields of each top-level entry.
list_simulator_runtime_mounts() {
  awk -v wanted="${2:-}" '
    function text_value(line) {
      sub(/^[^:]*:[ \t]*"/, "", line)
      sub(/".*$/, "", line)
      gsub(/\\\//, "/", line)
      return line
    }
    function emit() {
      if (id != "" && (wanted == "" || id == wanted)) print id "\t" (state == "" ? "-" : state) "\t" (mount == "" ? "-" : mount)
      id = ""; state = ""; mount = ""
    }
    {
      line = $0; opens = gsub(/\{/, "", line)
      line = $0; closes = gsub(/\}/, "", line)
      if (depth == 2) {
        if ($0 ~ /^[ \t]*"runtimeIdentifier"[ \t]*:/) id = text_value($0)
        else if ($0 ~ /^[ \t]*"state"[ \t]*:/) state = text_value($0)
        else if ($0 ~ /^[ \t]*"mountPath"[ \t]*:/) mount = text_value($0)
      }
      before = depth
      depth += opens - closes
      if (before >= 2 && depth < 2) emit()
    }
  ' "$1"
}

# `<runtime identifier> <udid> <name>` of the device whose UDID is $2 in `xcrun simctl list devices -j` (file $1): the runtime a device is made of, read from the key of the array that holds it (one key per line, as simctl
# prints it). Nothing when the device is not listed.
read_listed_device() {
  awk -v wanted="$2" '
    function text_value(line) {
      sub(/^[^:]*:[ \t]*"/, "", line)
      sub(/".*$/, "", line)
      return line
    }
    {
      line = $0; opens = gsub(/\{/, "", line)
      line = $0; closes = gsub(/\}/, "", line)
      if (depth == 2 && $0 ~ /^[ \t]*"[^"]+"[ \t]*:[ \t]*\[/) { runtime = $0; sub(/^[ \t]*"/, "", runtime); sub(/".*$/, "", runtime) }
      if (depth == 3) {
        if ($0 ~ /^[ \t]*"udid"[ \t]*:/) udid = text_value($0)
        else if ($0 ~ /^[ \t]*"name"[ \t]*:/) name = text_value($0)
      }
      before = depth
      depth += opens - closes
      if (before >= 3 && depth < 3) {
        if (udid == wanted && udid != "") { print runtime, udid, name; exit }
        udid = ""; name = ""
      }
    }
  ' "$1"
}

# The name `simctl list devices` (text, file $1) gives device $2, or nothing when it does not list it.
read_listed_device_name() {
  check_is_udid "$2" || return 0
  sed -n "s/^[[:space:]]*\(.*\) ($2).*/\1/p" "$1" | head -n 1
}

# What is left of the time a settling check may take (`ios_settle_deadline`, in $SECONDS), capped at $1 and never below 1: a query or a sleep inside it never runs past the deadline by more than a second.
get_settle_budget() {
  local left=$1
  if [ -n "${ios_settle_deadline:-}" ]; then
    left=$((ios_settle_deadline - SECONDS))
    [ "$left" -le "$1" ] || left=$1
  fi
  [ "$left" -ge 1 ] || left=1
  printf '%s' "$left"
}

# The runtime the job's `ios-device` step will boot (sets settle_runtime): the runtime of the device recorded for this copy when `simctl list devices -j` lists it under this copy's own name — a device kept from job to job
# stays on its runtime after a newer one is installed — else the runtime the iOS check picked for a new device (ios_runtime). settle_runtime_is_devices is 1 only when the runtime was read off the recorded device itself.
# Fails when simctl cannot list the devices.
resolve_settle_runtime() {
  local list_file="$work/tmp/ios-devices-json.$$" udid listed
  settle_runtime=${ios_runtime:-}
  settle_runtime_is_devices=0
  udid=$(read_file "$proj/ios-simulator")
  check_is_udid "$udid" || return 0
  if ! run_bounded "$(get_settle_budget "$ios_runtime_list_sec")" xcrun simctl list devices -j > "$list_file" 2> /dev/null; then
    rm -f "$list_file"
    return 1
  fi
  listed=$(read_listed_device "$list_file" "$udid")
  rm -f "$list_file"
  # `<runtime> <udid> <name>`: the name may hold spaces, the runtime and the UDID do not.
  if [ -n "$listed" ] && [ "${listed#* * }" = "$ios_device_prefix$slug" ]; then
    settle_runtime=${listed%% *}
    settle_runtime_is_devices=1
  fi
  return 0
}

# A runtime's identifier as a person reads it: `iOS-27-1` for `com.apple.CoreSimulator.SimRuntime.iOS-27-1`.
get_short_runtime_name() {
  printf '%s' "${1##*.}"
}

# The record of the runtime $2 for work dir $1: `<boot> <since> <last> <fingerprint>` in `<work>/ios-runtimes/<runtime>.seen` — the streak of looks that found it usable on the same mounts (since when, the last look)
# for the start of the system `<boot>`. Sets record_boot, record_since, record_last, record_fingerprint; fails when there is no whole record.
read_ios_runtime_record() {
  local record_file="$1/ios-runtimes/$2.seen"
  record_boot=
  record_since=
  record_last=
  record_fingerprint=
  [ -n "$2" ] && [ -f "$record_file" ] || return 1
  read -r record_boot record_since record_last record_fingerprint < "$record_file" 2> /dev/null
  local field
  for field in "$record_boot" "$record_since" "$record_last" "$record_fingerprint"; do
    case $field in '' | *[!0-9]*) return 1 ;; esac
  done
  return 0
}

# May an iOS job of work dir $1 boot its simulator now, as far as the runtimes go? Returns 0 (yes) or 1 (wait, with runtime_settle_reason, short enough for a line of `runners`). The runtime looked at is the one the job will
# boot (`resolve_settle_runtime`), usable when one of its images is Ready and mounted (`simctl runtime list -j`). Stability — the same mounts for ios_runtime_stable_sec, in looks no more than ios_runtime_max_gap_sec apart,
# kept per system start and runtime in `<work>/ios-runtimes/<runtime>.seen` — is asked while the system started less than ios_settle_boot_window_sec ago (runtime_in_window=1), and when $2 is 1: a wait that began in the
# window keeps asking it after the window closes. Any look that is not a usable runtime (simctl cannot list, the runtime is not listed, no image Ready and mounted) breaks the streak. Outside the window and with
# no stability asked, a runtime that is not listed or a simctl that cannot list is no reason to wait.
check_ios_runtimes_settled() {
  local work_dir=$1 is_stability_kept=${2:-0} boot now looked_at list_file entries fingerprint since short is_stability_asked=0
  runtime_settle_reason=
  runtime_in_window=0
  boot=$(read_system_boot_epoch)
  now=$(date +%s)
  if [ -n "$boot" ] && [ "$now" -ge "$boot" ] && [ $((now - boot)) -lt "$ios_settle_boot_window_sec" ]; then
    runtime_in_window=1
  fi
  [ "$runtime_in_window" -eq 1 ] || [ "$is_stability_kept" -eq 1 ] && is_stability_asked=1
  mkdir -p "$work_dir/tmp" "$work_dir/ios-runtimes" 2> /dev/null
  if ! resolve_settle_runtime; then
    [ "$is_stability_asked" -eq 1 ] || return 0
    rm -f "$work_dir/ios-runtimes/${settle_runtime:-all}.seen"
    runtime_settle_reason="simctl cannot list the devices yet"
    return 1
  fi
  short=$(get_short_runtime_name "${settle_runtime:-the runtime}")
  list_file="$work_dir/tmp/ios-runtimes.$$"
  if ! run_bounded "$(get_settle_budget "$ios_runtime_list_sec")" xcrun simctl runtime list -j > "$list_file" 2> /dev/null; then
    rm -f "$list_file"
    [ "$is_stability_asked" -eq 1 ] || return 0
    rm -f "$work_dir/ios-runtimes/${settle_runtime:-all}.seen"
    runtime_settle_reason="simctl cannot list the runtimes yet"
    return 1
  fi
  entries=$(list_simulator_runtime_mounts "$list_file" "$settle_runtime")
  rm -f "$list_file"
  if [ -z "$entries" ]; then
    [ "$is_stability_asked" -eq 1 ] || return 0
    rm -f "$work_dir/ios-runtimes/${settle_runtime:-all}.seen"
    runtime_settle_reason="runtime $short not mounted yet"
    return 1
  fi
  # Outside the window only the job's own runtime is waited for: one the job does not use, broken for good, must not hold every job.
  [ "$is_stability_asked" -eq 1 ] || [ -n "$settle_runtime" ] || return 0
  # One usable image of the runtime is enough: a second, stale one that stays Unusable (two builds of one iOS version) must not hold every job.
  if [ -z "$(printf '%s\n' "$entries" | awk -F '\t' '$2 == "Ready" && $3 != "-" { print; exit }')" ]; then
    rm -f "$work_dir/ios-runtimes/${settle_runtime:-all}.seen"
    runtime_settle_reason="runtime $short not ready ($(printf '%s\n' "$entries" | awk -F '\t' '{ print ($2 == "-" ? "no state" : $2) ($3 == "-" ? ", unmounted" : ""); exit }'))"
    return 1
  fi
  [ "$is_stability_asked" -eq 1 ] || return 0
  # The same images on the same mounts as at the last look: a remount gives a runtime a new mount path. Only looks close enough together count as one streak: a long gap may have hidden a remount and back. The gap is
  # the time nobody looked — from the END of the last look's queries (`<last>`, stamped after them) to the START of this one (`now`) — so queries that take their whole budgets never break a streak.
  fingerprint=$(printf '%s\n' "$entries" | sort | cksum | awk '{ print $1 }')
  looked_at=$(date +%s)
  since=$now
  if read_ios_runtime_record "$work_dir" "${settle_runtime:-all}" && [ "$record_boot" = "${boot:-0}" ] && [ "$record_fingerprint" = "$fingerprint" ] && [ $((now - record_last)) -le "$ios_runtime_max_gap_sec" ]; then
    since=$record_since
  fi
  printf '%s %s %s %s\n' "${boot:-0}" "$since" "$looked_at" "$fingerprint" > "$work_dir/ios-runtimes/${settle_runtime:-all}.seen.$$" && mv "$work_dir/ios-runtimes/${settle_runtime:-all}.seen.$$" "$work_dir/ios-runtimes/${settle_runtime:-all}.seen"
  [ $((looked_at - since)) -ge "$ios_runtime_stable_sec" ] && return 0
  runtime_settle_reason="runtime $short mounted $((looked_at - since)) s ago, needs $((ios_runtime_stable_sec / 60)) min stable"
  return 1
}

# Hold the `ios-device` step of work dir $1 until the runtimes have settled (`check_ios_runtimes_settled`), looking every ios_runtime_poll_sec, never past its own deadline of ios_runtime_settle_max_sec: every query and
# sleep inside it is cut to what is left (`get_settle_budget`). A wait that began while the system had just started keeps asking for stability after that window closes, until stable or its deadline. While it waits,
# the reason is in `<work>/ios-runtimes.wait` (rewritten at every look, so `probe` can tell a live wait from one a kill left behind) and said in the job's log once a minute. Always returns 0: a wait that ran out goes on,
# and says so — in other words than a settled one.
wait_for_ios_runtimes() {
  local work_dir=$1 started=$SECONDS said_at= is_stability_kept=0 nap_sec
  local note="$work_dir/ios-runtimes.wait"
  ios_settle_deadline=$((SECONDS + ios_runtime_settle_max_sec))
  while :; do
    if [ "$SECONDS" -ge "$ios_settle_deadline" ]; then
      say "the Simulator runtimes did not settle in $((ios_runtime_settle_max_sec / 60)) min (${runtime_settle_reason:-no look finished}): booting the simulator anyway"
      break
    fi
    if check_ios_runtimes_settled "$work_dir" "$is_stability_kept"; then
      [ -z "$said_at" ] || say "the Simulator runtimes have settled after $((SECONDS - started)) s: booting the simulator"
      break
    fi
    [ "$runtime_in_window" -eq 1 ] && is_stability_kept=1
    { printf '%s\n' "$runtime_settle_reason" > "$note.tmp.$$" && mv "$note.tmp.$$" "$note"; } 2> /dev/null
    if [ -z "$said_at" ] || [ $((SECONDS - said_at)) -ge 60 ]; then
      say "waiting before the simulator boots: $runtime_settle_reason"
      said_at=$SECONDS
    fi
    [ "$SECONDS" -lt "$ios_settle_deadline" ] || continue
    nap_sec=$(get_settle_budget "$ios_runtime_poll_sec")
    sleep "$nap_sec"
  done
  ios_settle_deadline=
  rm -f "$note"
  return 0
}

# Does this runner give a job that needs iOS a device of its own — the step that waits for the runtimes, boots it and watches it? A paired runner whose iOS check passed and names a device type. `prepare_job_simulator`
# and `probe` ask the same: only a job that really waits is said to.
check_runner_gives_job_devices() {
  [ -n "$runner_state" ] && [ "$ios_boot_status" = ok ] && [ -n "$ios_device_type" ]
}

# What `probe` puts first in an `ios: yes` while iOS jobs are held for the runtimes (short: `runners` shows 80 characters of the line): the reason a waiting step wrote lately, or — the system started within the
# window and the check's runtime has not been seen settled since — that a job would wait now. Nothing otherwise, and nothing on a runner whose jobs do not go through that step. The probe never asks simctl itself: on an
# always-on Mac it runs in the System session, which may not see the runtimes.
describe_ios_runtime_wait() {
  local note="$work/ios-runtimes.wait" boot now age
  check_runner_gives_job_devices || return 0
  if [ -f "$note" ] && [ -n "$(find "$note" -maxdepth 0 -mmin -"$ios_runtime_wait_note_fresh_min" 2> /dev/null)" ]; then
    printf 'iOS jobs held: %s' "$(head -n 1 "$note" | tr -d '[:cntrl:]' | cut -c1-60)"
    return 0
  fi
  boot=$(read_system_boot_epoch)
  [ -n "$boot" ] || return 0
  now=$(date +%s)
  age=$((now - boot))
  [ "$age" -ge 0 ] && [ "$age" -lt "$ios_settle_boot_window_sec" ] || return 0
  if read_ios_runtime_record "$work" "${ios_runtime:-all}" && [ "$record_boot" = "$boot" ] && [ $((record_last - record_since)) -ge "$ios_runtime_stable_sec" ]; then
    return 0
  fi
  printf 'iOS jobs held up to %s min: Mac restarted %s min ago' "$(((ios_settle_boot_window_sec - age + 59) / 60))" "$((age / 60))"
}

# Is runtime $1 one whose wallpaper extensions are turned off — iOS 27.x, where the burst was measured (2026-12-16, iOS 27.1) and the owner approved the change? Any other or unknown runtime is left as it is: the setting
# persists on the device, and a later iOS gets it only once someone has measured it there.
check_runtime_gets_quiet_wallpaper() {
  local major
  case $1 in
    *.SimRuntime.iOS-[0-9]*) major=${1##*.SimRuntime.iOS-}; major=${major%%-*} ;;
    *) return 1 ;;
  esac
  case $major in '' | *[!0-9]*) return 1 ;; esac
  [ "$major" -eq 27 ]
}

# Turn off the wallpaper (Poster) extensions inside booted device $1: on every boot PosterBoard pre-renders its gallery — about 50 extension processes on 2026-12-16, each near a full core, while the job builds and launches.
# `launchctl disable` keeps it off for the device's next boots (a third-party measurement, not Apple documentation: the TPComm and caloryn projects, Xcode 27.0), `bootout` stops it in this one. Never a failure of the job:
# whatever happens is one line in its log. Output scratch file: $2.
quiet_device_wallpaper() {
  local udid=$1 output_file=$2 service=user/foreground/com.apple.PosterBoard
  if ! run_bounded "$ios_device_spawn_sec" xcrun simctl spawn "$udid" launchctl disable "$service" > "$output_file" 2>&1; then
    say "could not turn the simulator's wallpaper extensions (PosterBoard) off ($(tail -n 1 "$output_file" | cut -c1-200)): the job goes on with them"
    return 0
  fi
  if run_bounded "$ios_device_spawn_sec" xcrun simctl spawn "$udid" launchctl bootout "$service" > "$output_file" 2>&1; then
    say "turned the simulator's wallpaper extensions (PosterBoard) off"
  else
    say "turned the simulator's wallpaper extensions (PosterBoard) off for its next boots; stopping them in this one said: $(tail -n 1 "$output_file" | cut -c1-200)"
  fi
  return 0
}

# Write down, in `p/<slug>/ios-simulator-root`, the runtime root booted device $1 runs from (`simctl getenv <udid> SIMULATOR_ROOT`, else IPHONE_SIMULATOR_ROOT) — what the watch of the job looks at; no file when it cannot be told.
# Output scratch file: $2.
record_simulator_root() {
  local udid=$1 output_file=$2 variable root=
  rm -f "$proj/ios-simulator-root"
  for variable in SIMULATOR_ROOT IPHONE_SIMULATOR_ROOT; do
    run_bounded "$ios_device_spawn_sec" xcrun simctl getenv "$udid" "$variable" > "$output_file" 2> /dev/null || continue
    root=$(head -n 1 "$output_file")
    case $root in /*) [ -d "$root" ] && break ;; esac
    root=
  done
  if [ -n "$root" ]; then
    printf '%s\n' "$root" > "$proj/ios-simulator-root"
  else
    say "the runtime the simulator runs from could not be told: a runtime unmounted under it is noticed only by the app it leaves behind"
  fi
  return 0
}

# `ios-device <work> <slug> <job>`: the project copy's own Simulator device, ready — run BY the job as a step before its command (so on an always-on Mac in the login session, like every iOS step). First it waits for the
# runtime it will boot to settle (`wait_for_ios_runtimes`); the retired devices go next; then the device recorded in `p/<slug>/ios-simulator` is kept if `simctl list devices available` lists it under this copy's own name
# `charness-<slug>` — a record that names any other device (another copy's) is dropped and that device is left alone — else a new `charness-<slug>` is made of the device type and runtime the runner's last passing iOS
# check used, and recorded. The device chosen is PINNED for the job (`$jd/ios-udid`) before anything is done to it: the job's command gets it, and the shutdown at the job's end uses it — never the copy's record read
# again. It is booted and waited for. Exit 0: the pinned device is booted. Anything else says why on stdout (the job's log) and exits 1: the job then runs without REMOTE_RUN_IOS_SIMULATOR_UDID — a booted device nobody
# names is no harm, and the `xcrun` guard still protects the others.
cmd_ios_device() {
  set_paths "$1" "$2" "${3:-}"
  read_runner_state
  if [ "$ios_boot_status" != ok ] || [ -z "$ios_device_type" ]; then
    say "no simulator of its own: the runner's iOS check has not passed with a device type"
    return 1
  fi
  if ! command -v xcrun > /dev/null 2>&1; then
    say "no simulator of its own: xcrun is not on the PATH of this step"
    return 1
  fi
  mkdir -p "$work/tmp" 2> /dev/null
  local pin_file=
  [ -z "${jd:-}" ] || { pin_file="$jd/ios-udid"; rm -f "$pin_file"; }
  # Right after the Mac started, its runtimes are still being mounted and remounted: a simulator booted now may die under the job (see ios_settle_boot_window_sec).
  wait_for_ios_runtimes "$work"
  delete_retired_simulators "$work"
  local device_name="$ios_device_prefix$slug" udid listed_name all_file="$work/tmp/ios-all.$$" available_file="$work/tmp/ios-available.$$" output_file="$work/tmp/ios-step.$$" device_runtime=
  udid=$(read_file "$proj/ios-simulator")
  if ! run_bounded "$ios_device_list_sec" xcrun simctl list devices available > "$available_file" 2>&1; then
    say "no simulator of its own: simctl cannot list the simulators ($(tail -n 1 "$available_file" | cut -c1-200))"
    rm -f "$available_file"
    return 1
  fi
  listed_name=$(read_listed_device_name "$available_file" "$udid")
  if check_is_udid "$udid" && [ "$listed_name" = "$device_name" ]; then
    say "using the simulator $device_name ($udid) of this project's copy"
    # Its runtime only as read off the device itself by the last look of the wait; a look whose device list failed fell back to the check's pick, which may not be this device's.
    if [ "${settle_runtime_is_devices:-0}" -eq 1 ]; then
      device_runtime=$settle_runtime
    else
      say "the runtime of the kept simulator could not be read: its wallpaper extensions are left as they are"
    fi
  else
    # The device is not listed as available under this copy's name - or there is none yet. A session that sees no runtime lists nothing as available: that is no word for a device being gone, and none for making one.
    count_visible_simulator_runtimes "$work"
    if [ "$simctl_runtime_list_code" -ne 0 ] || [ "${simctl_runtime_count:-0}" -eq 0 ]; then
      say "no simulator of its own: this session sees no Simulator runtime, so no device can be told gone or made (CoreSimulator may still be starting)"
      rm -f "$available_file"
      return 1
    fi
    if [ -n "$udid" ]; then
      run_bounded "$ios_device_list_sec" xcrun simctl list devices > "$all_file" 2> /dev/null || : > "$all_file"
      listed_name=$(read_listed_device_name "$all_file" "$udid")
      rm -f "$all_file"
      case $listed_name in
        "$device_name")
          say "the simulator of this project's copy ($udid) is unavailable: making a new one"
          retire_copy_simulator "$work" "$proj"
          ;;
        '') say "the simulator of this project's copy ($udid) is gone: making a new one" ;;
        *) say "the recorded simulator ($udid) is $listed_name, not this copy's: it is left alone, and a new one is made" ;;
      esac
      rm -f "$proj/ios-simulator"
    fi
    if ! run_bounded "$ios_device_create_sec" xcrun simctl create "$device_name" "$ios_device_type" ${ios_runtime:+"$ios_runtime"} > "$output_file" 2>&1; then
      say "no simulator of its own: simctl create $device_name failed ($(tail -n 1 "$output_file" | cut -c1-200))"
      rm -f "$available_file" "$output_file"
      return 1
    fi
    udid=$(read_last_udid_line "$output_file")
    if [ -z "$udid" ]; then
      say "no simulator of its own: simctl create $device_name answered with no device id"
      rm -f "$available_file" "$output_file"
      return 1
    fi
    if ! { printf '%s\n' "$udid" > "$proj/ios-simulator.tmp.$$" && mv "$proj/ios-simulator.tmp.$$" "$proj/ios-simulator"; } 2> /dev/null; then
      say "no simulator of its own: the device $udid could not be written down"
      rm -f "$available_file" "$output_file" "$proj/ios-simulator.tmp.$$"
      return 1
    fi
    device_runtime=${ios_runtime:-}
    say "made the simulator $device_name ($udid) for this project's copy"
  fi
  # The job's own device from here on: whatever the copy's record says later, the job's end shuts THIS one down (also when the boot below fails).
  if [ -n "$pin_file" ] && ! { printf '%s\n' "$udid" > "$pin_file.tmp.$$" && mv "$pin_file.tmp.$$" "$pin_file"; } 2> /dev/null; then
    say "no simulator of its own: the device $udid could not be pinned for this job"
    rm -f "$available_file" "$output_file" "$pin_file.tmp.$$"
    return 1
  fi
  # An app a dead simulator of this device left running (a job that was SIGKILLed never reached its shutdown step) goes before the device boots again.
  end_device_leftover_processes "$udid"
  # Booting a device that is booted already is an error of simctl's, and no failure here.
  if ! run_bounded "$ios_device_boot_sec" xcrun simctl boot "$udid" > "$output_file" 2>&1 && ! grep -q 'current state: Booted' "$output_file"; then
    say "no simulator of its own: simctl boot $udid failed ($(tail -n 1 "$output_file" | cut -c1-200))"
    rm -f "$available_file" "$output_file"
    return 1
  fi
  if ! run_bounded "$ios_device_bootstatus_sec" xcrun simctl bootstatus "$udid" > "$output_file" 2>&1; then
    say "no simulator of its own: $udid did not finish booting in ${ios_device_bootstatus_sec}s"
    rm -f "$available_file" "$output_file"
    return 1
  fi
  check_runtime_gets_quiet_wallpaper "$device_runtime" && quiet_device_wallpaper "$udid" "$output_file"
  record_simulator_root "$udid" "$output_file"
  rm -f "$available_file" "$output_file"
  say "the simulator $device_name ($udid) is booted"
}

# `ios-device-shutdown <work> <slug> <udid>`: shut that device down — the step at the end of a job (frees its memory for the next one; never `erase`: the app installed on it is what the next job reuses). Bounded.
# A device that is shut down already is no failure.
cmd_ios_device_shutdown() {
  # Deaf to TERM, INT and HUP: this step is what a kill waits for (the device must be shut down after a kill), and a kill that reads the job's phase and sends TERM to the group is check-then-act - the job can enter this phase
  # in between, and a second kill (the lease watcher's, an agent's retry) arrives while it runs. `run_bounded` still SIGKILLs a `simctl` that hangs; an ignored signal stays ignored in what is exec'd from here.
  trap '' TERM INT HUP
  set_paths "$1" "$2" ""
  local udid=${3:-}
  if ! check_is_udid "$udid"; then
    say "not shutting a simulator down: $udid is no device id"
    return 1
  fi
  mkdir -p "$work/tmp" 2> /dev/null
  local output_file="$work/tmp/ios-shutdown.$$" code=0
  if run_bounded "$ios_device_shutdown_sec" xcrun simctl shutdown "$udid" > "$output_file" 2>&1 || grep -q 'current state: Shutdown' "$output_file"; then
    say "shut the simulator $udid down"
  else
    say "the simulator $udid could not be shut down ($(tail -n 1 "$output_file" | cut -c1-200))"
    code=1
  fi
  rm -f "$output_file"
  # Whichever way the shutdown went: an app whose simulator died under it is reached by nothing else, and would run on after the job.
  end_device_leftover_processes "$udid"
  return "$code"
}

# The moved-aside folders of project copy $2 under work dir $1 (`p/.trash-<slug>-<pid>`), one per line.
list_trash_of_slug() {
  local leftover
  for leftover in "$1"/p/.trash-"$2"-*; do
    [ -e "$leftover" ] && check_is_trash_of_slug "$leftover" "$2" && printf '%s\n' "$leftover"
  done
}

# `clean <work> <slug>`: remove ONE project copy because its owner is done with it (the last task of its project folder was closed), with the removal machinery of the prune — the copy-removal lock, the busy check (asked
# again of the moved-aside folder), the rename + `chmod` + `rm`. What differs from the prune: the copy is named, not guessed; and a job that ENDED lately keeps the copy only while nobody has fetched its results (the
# `fetched` mark of `wait` / `fetch` / a foreground run): the prune keeps it for result_keep_min whatever. A job that runs or waits, an `exec`, a job still being submitted and a held project lock refuse it — then nothing
# is removed. A folder an earlier removal left (`p/.trash-<slug>-<pid>`: cut off, or past its caller's time limit) is finished first, so «clean again» sees it through (when no copy is left and every leftover is being removed by a live process, the answer is `removing=` AT ONCE: that remover holds the copy-removal lock to the end of its `rm`, and waiting for it would only keep the caller silent). The answer is some lines on stdout (the exit status
# is 0 whenever the script could answer): `removed=<slug> freed_kb=<n> why=clean` (the copy, the leftover, or both: one line each) · `absent=<slug>` (no such copy, or a prune took it first) · `removing=<slug>` (a leftover
# whose remover still lives) · `busy=<slug> kind=<kind> job=<id|->` · `stuck=<slug>` (it would not go). Its jobs' logs and result files go with it.
cmd_clean() {
  local work_dir=$1 clean_slug=${2:-}
  check_name "$clean_slug"
  # The caller may hang up while this removes tens of GB (its call has a time limit); the removal goes on to its end.
  trap '' PIPE
  local clean_ignores_fetched=1
  local leftover is_trash_left=0 is_a_remover_gone=0
  while IFS= read -r leftover; do
    is_trash_left=1
    check_runner_pid_alive "${leftover##*-}" || is_a_remover_gone=1
  done < <(list_trash_of_slug "$work_dir" "$clean_slug")
  if [ ! -d "$work_dir/p/$clean_slug" ] && [ "$is_trash_left" -eq 0 ]; then
    printf 'absent=%s\n' "$clean_slug"
    return 0
  fi
  # No copy, and every leftover is being removed right now: nothing for this call to do, and nothing to wait for. The remover HOLDS the copy-removal lock until its `rm` ends, so waiting for the lock
  # would keep the caller silent for minutes to hear the same thing (or, once the remover is done, to find nothing at all).
  if [ ! -d "$work_dir/p/$clean_slug" ] && [ "$is_a_remover_gone" -eq 0 ]; then
    printf 'removing=%s\n' "$clean_slug"
    return 0
  fi
  begin_copy_removal "$work_dir" always
  local before_kb trash_code is_answered=0
  while IFS= read -r leftover; do
    read_disk_kb "$work_dir"
    before_kb=$disk_free_kb
    finish_trash_removal "$leftover"
    trash_code=$?
    is_answered=1
    case $trash_code in
      0) report_removed_since "$work_dir" "$clean_slug" "$before_kb" clean ;;
      1) printf 'removing=%s\n' "$clean_slug" ;;
      2) printf 'busy=%s kind=%s job=%s\n' "$clean_slug" "$copy_busy_kind" "$copy_busy_job" ;;
      3) printf 'stuck=%s\n' "$clean_slug" ;;
    esac
  done < <(list_trash_of_slug "$work_dir" "$clean_slug")
  local removal_code=0
  if [ ! -d "$work_dir/p/$clean_slug" ]; then
    removal_code=-1
  elif check_copy_is_busy "$work_dir" "$clean_slug"; then
    removal_code=3
  else
    remove_and_report_copy "$work_dir" "$clean_slug" clean
    removal_code=$?
  fi
  end_copy_removal "$work_dir"
  case $removal_code in
    2) printf 'absent=%s\n' "$clean_slug" ;;
    3) printf 'busy=%s kind=%s job=%s\n' "$clean_slug" "$copy_busy_kind" "$copy_busy_job" ;;
    # Everything that was there went while this call waited for the lock (another remover finished it): said as «nothing there», never as an empty answer.
    -1) [ "$is_answered" -eq 1 ] || printf 'absent=%s\n' "$clean_slug" ;;
  esac
  return 0
}

# `fetched <work> - <job>`: leave the mark that the results of finished job $3 are with whoever submitted it (`wait`, `fetch` and a foreground run call this once they have the files): `clean` then does not keep the copy for them.
cmd_fetched() {
  set_paths "$1" "$2" "$3"
  [ -d "$jd" ] || die "no such job: $job"
  touch "$jd/fetched"
}

# ─────────────────────────── adding the job to Pueue ───────────────────────────

# Quote one word for a shell (single quotes).
quote_word() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# The scheduling mutex of the project copy in folder $1: `<copy>/sched.lock`, made and broken by the project lock's helpers like the index lock (no job, a short age limit), waited for sched_lock_wait_sec at most. Fails when it
# could not be had: a caller then goes on without the scheduling it was to do (a job is queued the old way; an enqueue is left to the next `prepare` or `probe`).
acquire_sched_lock() {
  wait_for_lock_file "$1/sched.lock" "$sched_lock_wait_sec" "$sched_lock_max_age_min"
}

release_sched_lock() {
  release_own_lock "$1/sched.lock"
}

# Is any job of the project copy in folder $1 under way - it has a Pueue task, no result, and no process that has died? `active` counts only the jobs Pueue may run (not the stashed ones: those wait for the others), `any` all.
# A job that succeeded and is removing paths from the copy (phase `cleaning`, process alive) has its result already but still holds the project lock: it counts too, or a job submitted meanwhile would take a slot to sit in
# the lock wait. One whose process died in that phase does not (it would stall the project for ever).
check_project_has_unended_job() {
  local job_dir
  for job_dir in "$1"/jobs/*/; do
    [ -d "$job_dir" ] || continue
    if [ "$(read_file "$job_dir/phase")" = cleaning ] && check_runner_pid_alive "$(read_file "$job_dir/pid")"; then
      return 0
    fi
    check_job_dir_ended "$job_dir" && continue
    [ "$2" = active ] && [ -f "$job_dir/stashed" ] && continue
    return 0
  done
  return 1
}

# End the job in folder $2 of project copy $1 as one that never ran: its Pueue task is gone (the queue was reset by a hub removal or an unpair, a state file was lost). It reads as killed (137) with a line in its log, and its
# stash mark goes, so that it stops counting as under way and no later job of the project waits for it for ever.
end_lost_job() {
  printf 'remote-run: the Pueue task of this job is gone (the queue was reset, or Pueue lost it), so it did not run\n' >> "$2/log"
  touch "$2/task-removed"
  [ -f "$2/timeout" ] || touch "$2/killed"
  ( jd=$2; proj=$1; stage="$1/stage/$(basename "$2")"; finish_killed_job )
}

# End every job of the project copy in folder $1 that waits for a Pueue task Pueue does not have: a job with a task number, no result and no process (it never started) whose task is absent from Pueue's answer, or is
# done there. A Pueue that does not answer ends nothing, and the answer is 1 (a caller then judges nothing either). Pueue is asked once per such job and not at all when the project has none. The scheduling mutex must be held.
end_lost_jobs_of_project() {
  local job_dir task
  for job_dir in "$1"/jobs/*/; do
    [ -d "$job_dir" ] || continue
    job_dir=${job_dir%/}
    check_job_dir_ended "$job_dir" && continue
    [ -f "$job_dir/pid" ] && continue
    task=$(read_file "$job_dir/task-id")
    case $task in '' | *[!0-9]*) continue ;; esac
    read_job_task_state "$task" "$(basename "$job_dir")" || return 1
    case $job_task_state in
      absent | done) end_lost_job "$1" "$job_dir" ;;
    esac
  done
  return 0
}

# Settle the waiting jobs of the project copy in folder $1: end the ones whose Pueue task is gone (`end_lost_jobs_of_project`), then enqueue (`pueue enqueue`) the oldest stashed job - if no other job of the copy is under
# way: its predecessor ended (`finish_job`), or died before it could say so (the next `prepare` or `probe`, `enqueue_idle_stashed`; a `wait` on the stashed job, `kill_job`). A stashed job that has a result already (it was
# killed) only loses its mark. Under the scheduling mutex, so that a job being added at the same moment is either seen here (stashed before this looks) or sees its predecessor ended (and is queued as usual): none is left
# stashed with nobody to enqueue it. Pueue is asked only when a job waits for a task (a stashed one always does), and a Pueue that does not answer judges nothing: marks stay.
enqueue_idle_stashed_of_project() {
  local project_dir=$1 marker job_dir task stashed_marks
  acquire_sched_lock "$project_dir" || return 0
  if end_lost_jobs_of_project "$project_dir"; then
    stashed_marks=$(ls -1tr "$project_dir"/jobs/*/stashed 2> /dev/null)
    if [ -n "$stashed_marks" ] && ! check_project_has_unended_job "$project_dir" active; then
      while IFS= read -r marker; do
        [ -f "$marker" ] || continue
        job_dir=$(dirname "$marker")
        task=$(read_file "$job_dir/task-id")
        case $task in '' | *[!0-9]*) rm -f "$marker"; continue ;; esac
        if [ -f "$job_dir/exit" ]; then
          rm -f "$marker"
          continue
        fi
        read_job_task_state "$task" "$(basename "$job_dir")" || break
        if [ "$job_task_state" != present ]; then
          rm -f "$marker"
          continue
        fi
        pq enqueue "$task" < /dev/null > /dev/null 2>&1 && rm -f "$marker"
        break
      done <<< "$stashed_marks"
    fi
  fi
  release_sched_lock "$project_dir"
  return 0
}

# The safety net of the scheduling: every project copy of work dir $1 that has a stashed job, or a job waiting for a Pueue task (no process, no result: queued, or lost), gets `enqueue_idle_stashed_of_project` - a job that was
# SIGKILLed never ran its `finish_job`, so its successor would wait for ever; a job whose task Pueue lost (a reset) would be under way for ever, in `ls`, in the queued count, and in the way of the copy's removal.
# Run by `prepare` (inline: a job is starting) and by `probe` (detached, `settle-queue`: the answer never waits for it); both are asked often; costs a look at the job folders when nothing waits.
enqueue_idle_stashed() {
  local job_dir project_dir seen=" "
  for job_dir in "$1"/p/*/jobs/*/; do
    [ -d "$job_dir" ] || continue
    if [ ! -f "$job_dir/stashed" ]; then
      [ -f "$job_dir/task-id" ] && [ ! -f "$job_dir/exit" ] && [ ! -f "$job_dir/pid" ] || continue
    fi
    project_dir=${job_dir%/jobs/*}
    case $seen in *" $project_dir "*) continue ;; esac
    seen="$seen$project_dir "
    enqueue_idle_stashed_of_project "$project_dir"
  done
  return 0
}

# Is the job of `$jd` waiting for a Pueue task that Pueue does not have (the queue was reset, a state file was lost)? It has a task number, no process and no result, and Pueue's answer holds no task of that number with
# the job's label, or one that is done. A Pueue that does not answer says nothing: the job is not judged lost.
check_own_job_is_lost() {
  local task
  [ -f "$jd/exit" ] && return 1
  [ -f "$jd/pid" ] && return 1
  task=$(read_file "$jd/task-id")
  case $task in '' | *[!0-9]*) return 1 ;; esac
  read_job_task_state "$task" "$job" || return 1
  [ "$job_task_state" != present ]
}

# A caller that looks at the job of `$jd` (a `wait`, a `follow`, a lease, a `result`) ends it when Pueue has lost its task - a `pueue wait` on the number would return at once, or follow the stranger that holds the number
# now for hours, and `result` would show it as queued for ever - and lets the stashed jobs behind a job that never ran go (a job killed in the queue, or ended just now as lost). Cheap: one question to Pueue, for a job that
# has no process and no result yet.
end_own_job_if_lost() {
  check_own_job_is_lost && end_lost_job "$proj" "$jd"
  if [ -f "$jd/task-removed" ] && [ ! -f "$jd/pid" ]; then enqueue_idle_stashed_of_project "$proj"; fi
  return 0
}

# Add the job to Pueue. A job whose project copy has another job under way is added STASHED (`$jd/stashed`): Pueue starts tasks in order of their numbers, and a second job of a project that is started because a slot
# is free would sit in `waiting-lock` holding that slot, while a job of another project waits for it - a limit of 2 would often be 1. A stashed job takes no slot and is enqueued when its predecessor ends (`finish_job`),
# at the latest by the next `prepare` / `probe`. Not `pueue add --after`: a task runs only if what it follows ended well, and a red test must not fail the project's next job. The project lock stays what keeps two jobs of a copy
# apart; this only decides who may take a slot. Without the scheduling mutex the job is queued as before.
add_job() {
  local group=$1
  local script_path
  script_path=$(get_script_path)
  local command_line
  command_line="exec bash $(quote_word "$script_path") job $(quote_word "$work") $(quote_word "$slug") $(quote_word "$job")"
  local task stash_option= is_stashed=0 holds_sched_lock=0
  # The job's time limit counts from here (a foreground run's own timer does too): a job that waited its whole limit in the queue is
  # over when it starts (cmd_job), not given the limit again.
  date +%s > "$jd/queued-at"
  acquire_sched_lock "$proj" && holds_sched_lock=1
  if [ "$holds_sched_lock" -eq 1 ] && check_project_has_unended_job "$proj" any; then
    # A job Pueue has lost (its queue was reset) is over, not under way: ended first, or this job would wait for it for ever.
    pq status < /dev/null > /dev/null 2>&1 && end_lost_jobs_of_project "$proj"
    if check_project_has_unended_job "$proj" any; then
      is_stashed=1
      stash_option=--stashed
    fi
  fi
  if ! task=$(pq add --print-task-id $stash_option -g "$group" -l "rr-$job" -w "$proj" -- "$command_line"); then
    [ "$holds_sched_lock" -eq 1 ] && release_sched_lock "$proj"
    return 1
  fi
  printf '%s\n' "$task" > "$jd/task-id"
  [ "$is_stashed" -eq 1 ] && : > "$jd/stashed"
  [ "$holds_sched_lock" -eq 1 ] && release_sched_lock "$proj"
  return 0
}

cmd_submit() {
  set_paths "$1" "$2" "$3"
  refuse_without_gui_session
  add_job "${4:-default}" || die "pueue add failed (does the group \"${4:-default}\" exist on this runner?)"
  echo queued
}

# ─────────────────────────── killing ───────────────────────────

# Signal the whole process group of the job (the script, its command and everything the command started). Pueue runs a task as
# `sh -c <command>` in a process group of its own, and the command line of add_job starts with `exec`, so the job script IS that
# group's leader: a group-wide signal has no wrapper to end first (which made Pueue call the task done while the job still ran).
# The group is read from the LIVE job process at the moment of use and signalled only while the job leads its own group: a stale id,
# or a Pueue that stopped isolating its tasks, can never make this hit another group (pueued's, the caller's).
signal_job_group() {
  local job_pid group_id
  job_pid=$(read_file "$jd/pid")
  [ -n "$job_pid" ] && check_runner_pid_alive "$job_pid" || return 1
  group_id=$(ps -o pgid= -p "$job_pid" 2> /dev/null | tr -d ' ')
  [ -n "$group_id" ] && [ "$group_id" = "$job_pid" ] || return 1
  kill "-$1" -- "-$group_id" 2> /dev/null
}

# Pueue's own kill of the task `$1` of this job - only while the task under that number carries the job's label. Pueue hands a number it has freed to the next task it adds (after a `reset` it counts from 0 again), so a
# number written down long ago may be another project's running job: acting on one that was not confirmed would kill a stranger. A Pueue that does not answer confirms nothing.
kill_pueue_task_of_job() {
  check_task_belongs_to_job "$1" "$job" || return 1
  pq kill "$1" > /dev/null 2>&1
}

# Stop a job: a queued one is removed, a running one gets SIGTERM (its whole group) and, after the grace time, Pueue's own kill of the
# whole task tree. $1 says why: `timeout` when the caller's own time limit ran out (recorded like the job's own watchdog does it — 124,
# "timed out" — whichever of the two gets there first), anything else is a kill (137). A job with no process yet is looked up in Pueue by its LABEL first
# (`read_job_task_state`): its recorded number is acted on only when it is the job's own (`remove`), and a job Pueue has lost (a reset) is ended as one that never ran without a call on the number. The answer is 1 for a job
# that has no task, 2 when Pueue did not answer (nothing is done then: a number that was not confirmed is never acted on).
kill_job() {
  local task
  task=$(read_file "$jd/task-id")
  [ -n "$task" ] || return 1
  [ -f "$jd/exit" ] && return 0
  local has_process=1
  if [ ! -f "$jd/pid" ]; then
    has_process=0
    read_job_task_state "$task" "$job" || return 2
  fi
  if [ "${1:-}" = timeout ]; then
    touch "$jd/timeout"
  else
    touch "$jd/killed"
  fi
  if [ "$has_process" -eq 0 ]; then
    if [ "$job_task_state" != present ]; then
      end_lost_job "$proj" "$jd"
      enqueue_idle_stashed_of_project "$proj"
      return 0
    fi
    if pq remove "$task" > /dev/null 2>&1; then
      # Pueue gives a number it has freed to the next task it is asked to add: from here on `task-id` is a number that may belong to another
      # job, so nothing may act on it any more (`prune_work` skips such a job's task; waiting is decided by the exit file below).
      touch "$jd/task-removed"
      finish_killed_job
      # A job of the same project that waits stashed behind this one may go now (it is a no-op while another job of the project is under way).
      enqueue_idle_stashed_of_project "$proj"
      return 0
    fi
  fi
  # A job that is already shutting its Simulator device down is past its command: there is nothing left to stop, and a TERM to its group would reach the shutdown step (a second kill - the lease watcher's after the caller's,
  # an agent's retry - must not leave the device booted). The step itself ignores TERM as well (`shutdown_job_simulator`): this read is only the quick way out, and the phase may change right after it.
  if [ "$(read_file "$jd/phase")" != simulator-off ]; then
    signal_job_group TERM || kill_pueue_task_of_job "$task"
  fi
  local started=$SECONDS grace_sec=$kill_grace_sec
  while :; do
    check_job_ended && return 0
    # A job that is shutting its Simulator device down is given what that step is bounded by (and the agent's pick-up of it) before the group is SIGKILLed, which would leave the device booted. The hub's kill call
    # waits for the same number (`simulatorShutdownGraceSeconds` in exitCodes.ts).
    [ "$(read_file "$jd/phase")" = simulator-off ] && grace_sec=$((kill_grace_sec + ios_device_shutdown_sec + simulator_shutdown_slack_sec))
    [ $((SECONDS - started)) -ge "$grace_sec" ] && break
    sleep 0.2
  done
  hard_kill_job "$task"
  sleep 1
  # Its own `finish_job` did not run: the next stashed job of the project is enqueued here (the job's own watchdog, which is killed with it, leaves it to the next `prepare` / `probe`).
  enqueue_idle_stashed_of_project "$proj"
  return 0
}

# The lease watcher's kill (the caller is gone): a kill Pueue could not answer (`kill_job` returns 2: nothing was done) is tried again every kill_retry_sec until it answers or the job has its result - a queued job
# whose only kill was dropped would start when Pueue is back and run its whole limit with nobody watching. `$jd/kill-pending` is there meanwhile (`cmd_lease` lets the watcher finish).
kill_job_until_answered() {
  local kill_code
  while :; do
    kill_job "$@"
    kill_code=$?
    [ "$kill_code" -eq 2 ] || break
    : > "$jd/kill-pending"
    [ -f "$jd/exit" ] && break
    nap "$kill_retry_sec"
  done
  rm -f "$jd/kill-pending"
  return "$kill_code"
}

# SIGKILL of the whole group; Pueue's own kill follows only so that its task list agrees. Without a verifiable group, Pueue's kill
# is all there is. A job that is SIGKILLed cannot write its own result, so the result is recorded FIRST: when the caller is the job's own
# watchdog the group-wide SIGKILL takes the watchdog down with the job.
#
# TERM and HUP are ignored from here on: the record is what the lease's main flow (and a `kill` call) waits for, and the main flow ends the lease's
# watcher — this very process, when the watcher's kill is the one that got here first — the moment the record appears. A kill that still had its forks to do
# (`ps` and `tr` in `signal_job_group`: a second or more on a loaded machine) died between the record and its SIGKILL, and a command that ignores SIGTERM lived
# on in a job that was already "ended", with nobody left to stop it. HUP too: a caller's ssh session that closes must not take a kill half-way either.
hard_kill_job() {
  trap '' TERM HUP
  finish_killed_job
  signal_job_group KILL || kill_pueue_task_of_job "$1"
  kill_pueue_task_of_job "$1"
  return 0
}

# A job that was killed (never started and removed from the queue, or SIGKILLed after it ignored SIGTERM): its result is written the way a
# finished job writes it — 124 when its time limit did it, 137 otherwise — so it is an ENDED job: `wait` and `ls` read a code, the next job
# of the project takes over its lock at once, and prune removes it after 3 days like any other.
finish_killed_job() {
  [ -f "$jd/exit" ] && return 0
  rm -f "$jd/stashed"
  local code=137
  [ -f "$jd/timeout" ] && code=124
  # The watch of a lost simulator SIGKILLs a command that ignored its TERM: the job still ends as one whose simulator was lost.
  [ -f "$jd/simulator-lost" ] && code=125
  rm -rf "$stage"
  printf '%s\n' done > "$jd/phase"
  date +%s > "$jd/finished-at"
  touch "$proj/used"
  printf '%s\n' "$code" > "$jd/exit.tmp" && mv "$jd/exit.tmp" "$jd/exit"
}

# Ended = it wrote its exit file, or its process is gone.
check_job_ended() {
  [ -f "$jd/exit" ] && return 0
  local pid
  pid=$(read_file "$jd/pid")
  [ -n "$pid" ] && ! check_runner_pid_alive "$pid" && return 0
  return 1
}

# Prints `killed`, or `already-ended <code>` for a job that had finished before the kill came (nothing is killed then, and the caller
# must not be told it was).
cmd_kill() {
  set_paths "$1" "$2" "$3"
  if [ -n "$(read_file "$jd/task-id")" ] && [ -f "$jd/exit" ]; then
    echo "already-ended $(read_file "$jd/exit")"
    return 0
  fi
  kill_job "${4:-}" || case $? in
    2) die "Pueue did not answer, so the task of job $job could not be told from another job's: nothing was killed" ;;
    *) die "no such job: $job" ;;
  esac
  echo killed
}

# ─────────────────────────── log streaming ───────────────────────────

# Print what the log gained since $log_offset, and move the offset.
drain_log() {
  local size
  size=$(wc -c 2> /dev/null < "$jd/log" | tr -d ' ')
  [ -n "$size" ] || return 0
  if [ "$size" -gt "$log_offset" ]; then
    tail -c +"$((log_offset + 1))" "$jd/log" | head -c "$((size - log_offset))"
    log_offset=$size
  fi
}

# Stream the log until the file $jd/drain-stop appears, then print the rest. Runs as a background job.
stream_log() {
  log_offset=${1:-0}
  while [ ! -f "$jd/drain-stop" ]; do
    drain_log
    sleep "$drain_interval_sec"
  done
  drain_log
}

# Return when the job is over: Pueue says its task is done, or the job's exit file is there — whichever comes first, and at once if it
# already is. The exit file is the job's own record. The number of a task that was removed (a queued job that was killed) can be given to
# another job, and `pueue wait` on it would then follow THAT job for as long as it runs (hours, behind a busy group), or return at once
# for a number nobody holds: so the wait is cut as soon as the exit file appears, and the number is never trusted alone.
#
# The Pueue wait runs in a process group of its own (`set -m`, as `exec` does) and the cut signals the GROUP. `pq` is a function, so the
# background job is a subshell and `pueue wait` its child — unless the bash happens to run it in place of the subshell (5.3 can; 5.2, the
# bash of Ubuntu 24.04, does not). A kill of the subshell alone left `pueue wait` running for as long as the task, however many times
# the exit file won the race. Under job control bash no longer gives a background job /dev/null as stdin, so it is given here: in a
# lease the caller's stdin is the heartbeat stream, which only the lease watcher (fd 3) may read.
wait_for_task() {
  [ -f "$jd/exit" ] && return 0
  set -m
  wait_for_own_task "$1" < /dev/null > /dev/null 2>&1 &
  local waiter_pid=$!
  set +m
  local looks=0
  while kill -0 "$waiter_pid" 2> /dev/null; do
    if [ -f "$jd/exit" ]; then
      # The group, or the process alone when it did not get a group of its own: a group id that is not a live group is harmless.
      kill -- "-$waiter_pid" > /dev/null 2>&1 || kill "$waiter_pid" > /dev/null 2>&1
      break
    fi
    # A job that waits stashed is enqueued by the job before it when that one ends; one SIGKILLed together with its own watchdog never does, and nobody else may look (the safety net of `prepare` / `probe` needs a caller).
    # Whoever waits for the stashed job looks itself: cheap (a listing; Pueue is asked only when a mark is there).
    looks=$((looks + 1))
    if [ -f "$jd/stashed" ] && [ $((looks % (stash_recheck_sec * 5))) -eq 0 ]; then enqueue_idle_stashed_of_project "$proj"; fi
    sleep 0.2
  done
  { wait "$waiter_pid"; } 2> /dev/null
  # Pueue forgot the task while this waited (a reset ends its wait without a result), or the waiter ended a lost job: say so now, and let the jobs stashed behind it go.
  end_own_job_if_lost
  return 0
}

# What the waiter of `wait_for_task` runs, in its process group (so the exit file can cut it, however long a question to Pueue or its wait takes): a job Pueue has lost is ended instead of waited for - a `pueue wait`
# on its number would follow whoever holds the number now - else Pueue's wait.
wait_for_own_task() {
  if check_own_job_is_lost; then
    end_lost_job "$proj" "$jd"
    return 0
  fi
  pq wait "$1"
}

# Stream the log of the task until Pueue reports it done.
follow_until_done() {
  rm -f "$jd/drain-stop"
  stream_log "$1" &
  local streamer_pid=$!
  local task
  task=$(read_file "$jd/task-id")
  [ -n "$task" ] && wait_for_task "$task"
  touch "$jd/drain-stop"
  wait "$streamer_pid" 2> /dev/null
}

# Where `follow` starts in the log: the beginning, the end, or the last N lines.
resolve_follow_offset() {
  local size
  size=$(wc -c 2> /dev/null < "$jd/log" | tr -d ' ')
  size=${size:-0}
  case ${1:-start} in
    end) echo "$size" ;;
    tail:*)
      local tail_bytes
      tail_bytes=$(tail -n "${1#tail:}" "$jd/log" 2> /dev/null | wc -c | tr -d ' ')
      echo $((size - tail_bytes))
      ;;
    *) echo 0 ;;
  esac
}

cmd_follow() {
  set_paths "$1" "$2" "$3"
  local from_offset
  from_offset=$(resolve_follow_offset "${4:-start}")
  follow_until_done "$from_offset"
}

# After Pueue says a task is done, its own last file may still be a moment away: wait for the exit file, or for the job process to
# be gone (killed with SIGKILL, it never writes one), at most five seconds.
wait_for_exit_file() {
  local started=$SECONDS
  while [ ! -f "$jd/exit" ] && [ $((SECONDS - started)) -lt "$exit_file_wait_sec" ]; do
    check_job_ended && return 0
    sleep 0.2
  done
}

cmd_wait() {
  set_paths "$1" "$2" "$3"
  local task
  task=$(read_file "$jd/task-id")
  [ -n "$task" ] || die "no such job: $job"
  wait_for_task "$task"
  wait_for_exit_file
  echo done
}

# The facts of a job, one key=value per line (parsed by jobState.ts).
print_job_facts() {
  echo "slug=$slug"
  echo "exit=$(read_file "$jd/exit")"
  echo "phase=$(read_file "$jd/phase")"
  echo "task=$(read_file "$jd/task-id")"
  echo "started=$(read_file "$jd/started-at")"
  echo "finished=$(read_file "$jd/finished-at")"
  [ -f "$jd/timeout" ] && echo "timeout=1" || echo "timeout=0"
  [ -f "$jd/killed" ] && echo "killed=1" || echo "killed=0"
  [ -f "$jd/pid" ] && echo "has_pid=1" || echo "has_pid=0"
  [ -d "$jd/artifacts" ] && echo "artifacts=1" || echo "artifacts=0"
  echo "failed_step=$(read_file "$jd/failed-step")"
}

cmd_result() {
  set_paths "$1" "$2" "$3"
  [ -d "$jd" ] || die "no such job: $job"
  end_own_job_if_lost
  print_job_facts
}

cmd_meta() {
  set_paths "$1" "$2" "$3"
  cat "$jd/meta.json" 2> /dev/null || die "no such job: $job"
}

# The last N lines of a job's log (all of it when N is "all").
cmd_tail() {
  set_paths "$1" "$2" "$3"
  if [ "${4:-all}" = all ]; then cat "$jd/log" 2> /dev/null; else tail -n "$4" "$jd/log" 2> /dev/null; fi
}

# ─────────────────────────── the lease ───────────────────────────

# The caller writes one byte every few seconds. No byte for the lease time, or the end of its stream, means the caller is gone: the job
# is killed. A caller that finishes normally has no use for the lease any more because the job it guarded is over (the lease script
# stops its watcher when the job ends), and one that wants the job stopped says so with `kill` (an interrupted `exec` ends its stream on purpose, to have its command stopped).
# A stock sshd never notices a half-open connection, so this is the only thing that stops an orphaned job. The stream is the caller's,
# on fd 3 (a background job gets /dev/null as stdin, so the callers keep theirs there). A reader process does plain blocking reads and
# records each byte's arrival time; this loop compares the clock with it once a second — no `read -t`, whose exit status for a timeout
# is not the same in bash 3.2 (macOS) and bash 4+, and which would make a quiet second look like a closed connection.
watch_lease() {
  local lease_sec=$1
  lease_state_dir=
  lease_reader_pid=
  # The traps first: a command that ends at once gets the watcher a SIGTERM before it has done anything, and whatever it created by
  # then must go with it. The name is made here, not by a command substitution, so there is no instant with a dir nobody knows of.
  trap 'end_lease_watch' EXIT
  trap 'exit 143' TERM
  lease_state_dir="$work/tmp/lease.$$.$RANDOM"
  mkdir -p "$lease_state_dir" || return 1
  write_lease_beat
  (
    byte=
    while IFS= read -r -n 1 byte; do
      write_lease_beat
    done
    # SILENT, as the beat below: the watcher may have removed the directory already, and this line would follow the exit marker.
    { : > "$lease_state_dir/eof"; } 2> /dev/null
  ) <&3 &
  lease_reader_pid=$!
  local verdict=0
  local last_beat
  while :; do
    if [ -f "$lease_state_dir/eof" ]; then
      verdict=1
      break
    fi
    last_beat=$(cat "$lease_state_dir/beat" 2> /dev/null)
    case $last_beat in
      '' | *[!0-9]*) ;;
      *) [ $(($(date +%s) - last_beat)) -ge "$lease_sec" ] && { verdict=1; break; } ;;
    esac
    sleep "$heartbeat_poll_sec"
  done
  end_lease_watch
  return "$verdict"
}

# The time of the latest heartbeat, replaced atomically: a plain `> beat` truncates the file first, and a watcher that read it in
# that instant got an empty string, whose arithmetic is a syntax error that ended the watcher without a verdict.
# SILENT: the watcher's end removes the directory while the reader may be between its `date` and its `mv`, and that `mv: cannot stat …` came out on the
# caller's stderr AFTER the exit marker of `exec` — the marker must be the last thing there (a flake of the exec test under load). A beat that cannot be
# written for a directory that is gone is nothing to say.
write_lease_beat() {
  { date +%s > "$lease_state_dir/beat.new" && mv -f "$lease_state_dir/beat.new" "$lease_state_dir/beat"; } 2> /dev/null
}

end_lease_watch() {
  [ -n "${lease_reader_pid:-}" ] && stop_background_job "$lease_reader_pid"
  [ -n "${lease_state_dir:-}" ] && rm -rf "$lease_state_dir"
}

ms_to_sec() {
  awk -v ms="$1" 'BEGIN { s = int((ms + 999) / 1000); if (s < 2) s = 2; print s }'
}

cmd_lease() {
  set_paths "$1" "$2" "$3"
  local group=$4
  local lease_sec
  lease_sec=$(ms_to_sec "$5")
  refuse_without_gui_session
  # A background job gets /dev/null as stdin unless job control is on: keep the caller's stream on fd 3 for the watcher.
  exec 3<&0
  add_job "$group" || die "pueue add failed (does the group \"$group\" exist on this runner?)"
  rm -f "$jd/drain-stop"
  stream_log 0 &
  local streamer_pid=$!
  (
    watch_lease "$lease_sec" || kill_job_until_answered
  ) &
  local watcher_pid=$!
  local task
  task=$(read_file "$jd/task-id")
  wait_for_task "$task"
  # The watcher goes with the job - except one that is still retrying a kill Pueue could not answer: it is let finish, or the queued job it is about to stop would start when Pueue is back and run unwatched.
  if [ -f "$jd/kill-pending" ]; then
    wait "$watcher_pid" 2> /dev/null
  else
    stop_background_job "$watcher_pid"
  fi
  wait_for_exit_file
  touch "$jd/drain-stop"
  wait "$streamer_pid" 2> /dev/null
}

# ─────────────────────────── the job (the Pueue task) ───────────────────────────

lock_held=0
# The copy's number (empty: none was given) and its Simulator device (empty: none), set by cmd_job; `$jd/runner-env` is written from them.
copy_index=
ios_udid=
tmpdir_set_aside=
# 1 once the job has started the step that makes its Simulator device: whatever state that step left it in, the job shuts the device down at its end.
ios_device_step_started=0
# 1 once a TERM, INT or HUP has reached the job (its trap in `cmd_job` sets it): `run_step` starts no step after that. Set here so that a step run outside `cmd_job` reads it too.
killed=0

# The project lock is a FILE made with the shell's own exclusive create (`set -C`, noclobber: open(O_EXCL)) — never with `mkdir`. The uutils
# coreutils that current Ubuntu ships as /usr/bin/mkdir let several simultaneous `mkdir` of one path ALL succeed (measured here: 265 races
# of 1200 with five contenders), which gave two jobs of one project the lock together. The file holds the holder's pid and job, two lines,
# written by the very redirection that creates it. Succeeds only for the one that created the file.
create_lock_file() {
  ( set -C; printf '%s\n%s\n' "$$" "$job" > "$1" ) 2> /dev/null
}

# Read the lock file $1 into holder_pid and holder_job (empty when it is missing or has no holder written yet).
read_lock_holder() {
  holder_pid=
  holder_job=
  { IFS= read -r holder_pid; IFS= read -r holder_job; } 2> /dev/null < "$1"
  return 0
}

# Is the lock held by nobody any more? Its holder's process is gone (or a stranger's now: check_runner_pid_alive), or its job has an exit record, or it is over lock_max_age_min old (when that is set), or no
# holder was ever written and it is over a minute old (its creator died between creating the file and writing it).
check_lock_is_stale() {
  local holder_pid holder_job
  read_lock_holder "$lock"
  if [ -n "$holder_pid" ] && ! check_runner_pid_alive "$holder_pid"; then
    return 0
  fi
  # The holder's job has ended — except while it removes paths from the copy after a job that worked (`finish_job` writes the result BEFORE that and keeps the lock to the end of the removal; a holder that dies meanwhile is caught by the pid test above).
  if [ -n "$holder_job" ] && [ -f "$jobs_dir/$holder_job/exit" ] && [ "$(read_file "$jobs_dir/$holder_job/phase")" != cleaning ]; then
    return 0
  fi
  if [ "$lock_max_age_min" -gt 0 ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +"$lock_max_age_min" 2> /dev/null)" ]; then
    return 0
  fi
  [ -z "$holder_pid" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2> /dev/null)" ]
}

# Break a stale lock — by ONE waiter at a time, and only the lock of the very holder that was seen dead. Several waiters can see the same
# dead holder at once; if each simply removed the lock, a slow one could remove the lock a faster one had already re-created, and two jobs
# of a project would run on one tree. So the RIGHT to break the lock of holder (pid, job) is a file named for that holder, made with the
# exclusive create: of the waiters that saw it, one wins and the others yield. That holder can never hold the lock again (its process is
# gone, its job id is unique), so once the winner has seen the lock still carries that holder, nothing but the winner can remove it, and a
# lock some other job has taken since is not that holder's and is left alone. Returns 1 when another waiter is at it.
break_stale_lock() {
  local holder_pid holder_job
  read_lock_holder "$lock"
  check_lock_is_stale || return 0
  break_lock_of_holder "$holder_pid" "$holder_job"
}

# The right to break the lock of holder $1/$2 (pid, job): the file `$lock.breaking.<pid>.<job>.<generation>`. A winner that died leaves its
# file behind, held by a process that is gone: the next waiter takes the next generation of the name — and again only one of them wins it.
# A name is made of the holder's own words only (a lock file with something else in it must not name a path).
break_lock_of_holder() {
  local stale_pid=$1 stale_job=$2
  case $stale_pid in *[!0-9]*) stale_pid= ;; esac
  case $stale_job in *[!A-Za-z0-9._-]*) stale_job= ;; esac
  local generation=0 right
  while :; do
    right="$lock.breaking.${stale_pid:-none}.${stale_job:-none}.$generation"
    create_lock_file "$right" && break
    check_breaker_is_alive "$right" && return 1
    generation=$((generation + 1))
  done
  # The lock must carry that holder AND still be stale. For a named holder the second test adds nothing (it is dead for good). For a lock
  # with no holder written it is what matters: every fresh lock is empty for a moment between its creation and the write of its pid, so
  # "no holder" names no one in particular — only the over-a-minute test tells a creator that died from one that is about to write.
  local holder_pid holder_job
  read_lock_holder "$lock"
  if [ "$holder_pid" = "$1" ] && [ "$holder_job" = "$2" ] && check_lock_is_stale; then
    rm -f "$lock"
  fi
  return 0
}

# Is the breaker that made the right file $1 still at it? Its process is alive — the test the lock itself uses, so a breaker that is merely
# slow (a busy disk) keeps its right however long it takes — and its job has no exit record (the lock's second test: a breaker that died
# and whose pid went to some long-lived process would otherwise hold its right for ever, and the project's queue would never drain). A file
# with no process written yet is a breaker between creating it and writing it: it counts until it is over a minute old.
check_breaker_is_alive() {
  local holder_pid holder_job
  read_lock_holder "$1"
  if [ -n "$holder_job" ] && [ -f "$jobs_dir/$holder_job/exit" ]; then
    return 1
  fi
  if [ -n "$holder_pid" ]; then
    check_runner_pid_alive "$holder_pid"
    return
  fi
  [ -z "$(find "$1" -maxdepth 0 -mmin +1 2> /dev/null)" ]
}

acquire_lock() {
  local noticed=0
  local holder_pid holder_job
  while ! create_lock_file "$lock"; do
    [ "$killed" -eq 1 ] && return 1
    if check_lock_is_stale && break_stale_lock; then
      continue
    fi
    if [ "$noticed" -eq 0 ]; then
      read_lock_holder "$lock"
      say "waiting for job ${holder_job:-another job} of this project"
      noticed=1
    fi
    nap "$lock_poll_sec"
  done
  lock_held=1
  # The rights to break the lock name holders that are gone and can never hold it again: nothing needs them any more.
  rm -f "$lock".breaking.* 2> /dev/null
  return 0
}

# Give the lock back — only if it is still ours (a lock that was broken as stale and taken by another job is not ours to remove).
release_lock() {
  if [ "$lock_held" -eq 1 ]; then
    local holder_pid holder_job
    read_lock_holder "$lock"
    if [ "$holder_pid" = "$$" ] && [ "$holder_job" = "$job" ]; then
      rm -f "$lock"
    fi
  fi
  lock_held=0
}

remove_tree_file() {
  check_relative_path "$1" || return 0
  rm -f "$tree/$1"
  local dir
  dir=$(dirname "$1")
  while [ "$dir" != "." ] && rmdir "$tree/$dir" 2> /dev/null; do
    dir=$(dirname "$dir")
  done
}

# The apply step: delete what the previous submit had and this one has not, copy the staged files over, keep this submit's list.
sync_tree() {
  mkdir -p "$tree"
  if [ -f "$proj/manifest" ]; then
    sort "$proj/manifest" > "$jd/manifest.old.sorted"
    sort "$jd/manifest" > "$jd/manifest.new.sorted"
    comm -23 "$jd/manifest.old.sorted" "$jd/manifest.new.sorted" | while IFS= read -r removed_file; do
      remove_tree_file "$removed_file"
    done
  fi
  # --modify-window=-1: compare the mtimes to the nanosecond too — a same-length edit within one second of the previous version is
  # otherwise "unchanged" (rsync's quick check) and the copy would keep the old file.
  rsync -a --modify-window=-1 --exclude=/.git "$stage/" "$tree/" || return 1
  if [ -d "$stage/.git" ]; then
    mkdir -p "$tree/.git"
    rsync -a --modify-window=-1 --delete "$stage/.git/" "$tree/.git/" || return 1
  else
    # `.git` only with --with-git: a copy that got one from an earlier run must not keep serving its stale history.
    rm -rf "$tree/.git"
  fi
  cp "$jd/manifest" "$proj/manifest"
  rm -rf "$stage"
}

cmd_sync_tree() {
  set_paths "$1" "$2" "$3"
  sync_tree || die "apply failed"
}

# The first lines of what is on stdin that look like an error, each cut short and none twice (this script's own lines excluded). The ROOT cause
# comes first: what a tool prints last is its summary of the failure («couldn't be built successfully», «exit code 1»), and the last lines are
# all `wait` shows.
first_error_lines() {
  grep -a -v '^remote-run: ' | grep -a -i -E "$error_line_pattern" | tr -d '\033\r' | cut -c1-240 | awk '!seen[$0]++' | head -n "$failed_step_error_lines"
}

# The dependencies step failed: say why in the job's log, from the step's own output (everything of the log after byte offset $1) — its first
# error lines, and the first error lines of the build log the tool names (yarn: «logs can be found here: …/build.log»; yarn removes it with its
# temp folder when it exits, then the way to get the build output into the log is said instead).
describe_failed_step() {
  local first_errors build_log
  first_errors=$(tail -c +"$(($1 + 1))" "$jd/log" 2> /dev/null | first_error_lines)
  [ -n "$first_errors" ] || return 0
  say "the first errors of the dependencies step (all of its output is in the log):"
  printf '%s\n' "$first_errors" | sed 's/^/remote-run:   /'
  for build_log in $(tail -c +"$(($1 + 1))" "$jd/log" 2> /dev/null | grep -a -o -E 'logs can be found here: [^[:space:])]+/build\.log' | sed 's/.*here: //' | awk '!seen[$0]++' | head -n 2); do
    if [ -f "$build_log" ]; then
      say "the build log the tool names, $build_log — its first errors:"
      first_error_lines < "$build_log" | sed 's/^/remote-run:   /'
    else
      say "the build log the tool names, $build_log, is gone (the tool removes it when it exits): run the step again with -e YARN_ENABLE_INLINE_BUILDS=1 to get the build output into the log"
    fi
  done
}

# ─────────────────────────── seeding a new copy from a sibling ───────────────────────────

# A copy's dependencies are most of its size (a React Native monorepo: ~13 GB of `node_modules` and `Pods`), and every new copy of a project installed them from scratch. A NEW copy (the first job of it: no manifest yet) is seeded from a
# sibling instead: a copy of the same REPOSITORY — the job's `project-key` (the main box's hash of the user and the repository's root commit: the same in every clone and worktree whatever the folder is called, and different for
# another project or another user whose folder shares a name), kept in the copy as `p/<slug>/project-key`; a copy or a job without one is never a source or seeded — whose dependencies step finished (`deps.hash` is there): the one with this
# job's own install key first, then the most recently used. The folders are CLONES, copy-on-write, so nothing is ever shared for writing (one copy's build cannot touch the other's files): on a Mac `/bin/cp -cR` (clonefile(2); the system's own
# cp, not whatever comes first on a PATH that has GNU coreutils), elsewhere `cp --reflink=always`, and where the filesystem cannot clone nothing is seeded at all — a plain copy would take MORE disk than the install it replaces when the
# project's package manager links files into a store (hard links are only kept inside the copied set). Carried: every top-level `node_modules` (the root's and each workspace's, never one inside another) and, for every `<app>/ios/Pods`,
# the whole `<app>/ios` when the new tree has the app folder but no `ios` (an Expo prebuild app keeps its `ios` out of git: the native project, its prebuild marker and its Pods come along; cloned entry by entry, `build` skipped) or just the `Pods` when it has an
# `ios` of its own — each with `ios/build/generated`, the codegen pods' sources `pod install` writes (a build with its `pod install` skipped needs them); never the build output (`ios/build` but for `generated`, `android/build`, `.cxx`, `.gradle`: absolute
# paths of the sibling are in them), and nothing whose parent folder the new tree lacks. `deps.hash` is written only when the sibling's key equals this job's —
# then the dependencies step is skipped; a different key still runs it, on top of what is there.
# The sibling is taken under its project lock, tried once and never waited for (a job that holds it may be in its dependencies step or a build): a busy sibling is passed over for the next. Seeding never fails the job: whatever goes wrong
# removes the partial seed, says one line and leaves the install to run from scratch. The folders are cloned into `seed.tmp` of the new copy and only then moved into place, so a job cut off half-way leaves no half-made `node_modules`.
# What was cloned shares its disk blocks with its source until a file is written: the new copy's `seeded-from` names the copy the blocks first came from (the source's own `seeded-from`, else the source), the source gets a `seed-shared`
# mark, and the free-space prune does not read a removal of a copy that still shares as «the disk is not following» (`check_copy_shares_blocks`). The prune of a submit of a new copy leaves the sibling it would be seeded from to the last.

# Is the filesystem of work dir $1 one that clones files — can the seed clone at all? A Mac's `cp -c` replaces itself by a plain copy where it cannot, which the APFS volume a runner lives on never needs; elsewhere a file of 64 KiB is cloned
# with `--reflink=always`, which fails where the filesystem has no reflink (ext4), and the seed is then not made.
check_filesystem_clones_files() {
  [ "$(uname -s)" = Darwin ] && return 0
  local probe_dir="$1/tmp/clone-probe.$$" is_cloned=1
  mkdir -p "$probe_dir" 2> /dev/null || return 1
  head -c 65536 /dev/zero > "$probe_dir/source" 2> /dev/null && cp --reflink=always "$probe_dir/source" "$probe_dir/clone" 2> /dev/null && is_cloned=0
  rm -rf "$probe_dir"
  return "$is_cloned"
}

# Clone folder $1 to the path $2 (its parent exists, $2 does not): copy-on-write, or it fails. The Mac's own `cp` is asked for by its path (darwin_cp): a GNU `cp` earlier on the PATH (Homebrew coreutils) reads `-c` as
# `--preserve=context`.
clone_folder() {
  if [ "$(uname -s)" = Darwin ]; then
    "$darwin_cp" -cR "$1" "$2"
  else
    cp -a --reflink=always "$1" "$2"
  fi
}

# The slugs of the copies a new copy (slug $1, install key $2, repository $3) may be seeded from, one per line, best first: copies of the same repository (their `project-key`) whose dependencies step finished, those with the same install
# key before the others, each group the most recently used first. None for a job that has no repository key.
list_seed_siblings() {
  local own_slug=$1 install_key=$2 project_key=$3 used_file sibling_slug sibling_key same_key= other_key=
  [ -n "$project_key" ] || return 0
  while IFS= read -r used_file; do
    sibling_slug=${used_file%/used}
    sibling_slug=${sibling_slug##*/}
    [ "$sibling_slug" != "$own_slug" ] || continue
    [ "$(read_file "$work/p/$sibling_slug/project-key")" = "$project_key" ] || continue
    [ -d "$work/p/$sibling_slug/tree" ] || continue
    sibling_key=$(read_file "$work/p/$sibling_slug/deps.hash")
    [ -n "$sibling_key" ] || continue
    if [ "$sibling_key" = "$install_key" ]; then
      same_key="$same_key$sibling_slug"$'\n'
    else
      other_key="$other_key$sibling_slug"$'\n'
    fi
  done < <(ls -1t "$work"/p/*/used 2> /dev/null)
  printf '%s%s' "$same_key" "$other_key"
}

# The copy remembers which repository it is of — the job's `project-key` — for the copies that are seeded from it and for its own seed. A job that has none (a repository with no commit yet) leaves the copy with none.
persist_project_key() {
  local key
  key=$(read_file "$jd/project-key")
  case $key in
    '' | *[!0-9a-f]*) rm -f "$proj/project-key"; return 0 ;;
  esac
  printf '%s\n' "$key" > "$proj/project-key"
}

# The folders of the copy tree $1 a seed looks at, relative to it (`./node_modules`, `./projects/app/ios/Pods`), one per line: the dependencies down to seed_find_depth, the build output folders and `.git` pruned from the walk.
list_seed_folders() {
  (cd "$1" && find . -maxdepth "$seed_find_depth" \( -name .git -o -name .gradle -o -name .cxx -o -path '*/ios/build' -o -path '*/android/build' \) -prune -o \( -name node_modules -o -path '*/ios/Pods' \) -type d -print -prune 2> /dev/null)
}

# In the cloned dependencies folder $1: the build output a package left in itself (Gradle's and CMake's folders hold the sibling's absolute paths) does not come along. Failing to remove one is no reason to give up the seed.
remove_seeded_build_output() {
  find "$1" -maxdepth "$seed_clean_depth" \( -path '*/android/build' -o -path '*/android/.cxx' -o -path '*/ios/build' -o -name .gradle \) -type d -prune -exec rm -rf {} + 2> /dev/null
  return 0
}

# What a seed carries for the sibling's folder $1 (relative): the folder itself — except that a `<app>/ios/Pods` is carried as the whole `<app>/ios` when the new tree has the app folder and no `ios` (an app whose `ios` git ignores).
# Sets seed_carried (the relative path to clone).
get_seed_carried_path() {
  seed_carried=$1
  case $1 in
    */ios/Pods | ios/Pods)
      local ios_dir=${1%/Pods}
      [ ! -e "$tree/$ios_dir" ] && [ ! -L "$tree/$ios_dir" ] && [ -d "$tree/$(dirname "$ios_dir")" ] && seed_carried=$ios_dir
      ;;
  esac
  return 0
}

# Clone the `ios` folder $1 of an app as $2 WITHOUT its derived data: every entry of it but `build` one by one — never `build` as a whole, which holds ~8.5 GB of derived data and would be cloned and removed again under the sibling's lock (a job of
# the sibling waits for it) — and then `build/generated` (`build_data_kept_name`), the codegen pods' sources, as the one thing of `build` that belongs to the native project. Fails when a clone fails (`seed_failure` says why when it is a stop).
clone_ios_folder() {
  local entry name
  mkdir -p "$2" || return 1
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=${entry##*/}
    [ "$name" != build ] || continue
    if [ "$killed" -eq 1 ]; then
      seed_failure="the job was stopped"
      return 1
    fi
    clone_folder "$entry" "$2/$name" || return 1
  done
  clone_generated_folder "$1" "$2"
}

# Clone the `build/generated` folder of the `ios` folder $1 into the `ios` folder $2 (made if need be), when there is one and it is a real folder.
clone_generated_folder() {
  [ -d "$1/build/$build_data_kept_name" ] && [ ! -L "$1/build/$build_data_kept_name" ] || return 0
  mkdir -p "$2/build" && clone_folder "$1/build/$build_data_kept_name" "$2/build/$build_data_kept_name"
}

# Clone the folders of sibling $1 into $2 (the new copy's `seed.tmp`), the sibling's lock held by the caller. Sets seed_folders (the relative paths cloned, one per line) and, on a failure, seed_failure. Fails when nothing was
# carried (with seed_failure empty: the sibling has nothing the new copy can take) or a clone failed.
clone_sibling_folders() {
  local sibling_tree="$work/p/$1/tree" seed_dir=$2 relative parent listed_path generated_path
  seed_folders=
  seed_failure=
  if ! mkdir -p "$seed_dir"; then
    seed_failure="cannot make $seed_dir"
    return 1
  fi
  while IFS= read -r relative; do
    relative=${relative#./}
    [ -n "$relative" ] && check_relative_path "$relative" || continue
    listed_path=$relative
    get_seed_carried_path "$relative"
    relative=$seed_carried
    parent=$(dirname "$relative")
    # Not into a workspace the new revision no longer has, and never over what the new copy already holds.
    [ -d "$tree/$parent" ] && [ ! -e "$tree/$relative" ] && [ ! -L "$tree/$relative" ] || continue
    if [ "$killed" -eq 1 ]; then
      seed_failure="the job was stopped"
      return 1
    fi
    if [ "${relative##*/}" = ios ]; then
      # The whole native project of an app whose `ios` git ignores: entry by entry, its derived data left behind.
      if ! mkdir -p "$seed_dir/$parent" || ! clone_ios_folder "$sibling_tree/$relative" "$seed_dir/$relative"; then
        [ -n "$seed_failure" ] || seed_failure="cloning $relative failed"
        return 1
      fi
    elif ! mkdir -p "$seed_dir/$parent" || ! clone_folder "$sibling_tree/$relative" "$seed_dir/$relative"; then
      seed_failure="cloning $relative failed"
      return 1
    fi
    [ "${relative##*/}" != node_modules ] || remove_seeded_build_output "$seed_dir/$relative"
    seed_folders="$seed_folders$relative"$'\n'
    # `Pods` carried into an `ios` the new tree already has: the codegen pods' sources the Pods project refers to come with it, when the new tree has none.
    if [ "$relative" = "$listed_path" ] && [ "${relative##*/}" = Pods ]; then
      generated_path="$(dirname "$relative")/build/$build_data_kept_name"
      if [ -d "$sibling_tree/$generated_path" ] && [ ! -L "$sibling_tree/$generated_path" ] && [ ! -e "$tree/$generated_path" ] && [ ! -L "$tree/$generated_path" ]; then
        if ! mkdir -p "$seed_dir/$(dirname "$generated_path")" || ! clone_folder "$sibling_tree/$generated_path" "$seed_dir/$generated_path"; then
          seed_failure="cloning $generated_path failed"
          return 1
        fi
        seed_folders="$seed_folders$generated_path"$'\n'
      fi
    fi
  done <<< "$(list_seed_folders "$sibling_tree")"
  [ -n "$seed_folders" ]
}

# Seed the new copy of this job from a sibling (see the section's comment); $1 = the job's install key. Always returns 0 — the job goes on, with what the seed gave it or without.
seed_new_copy() {
  local install_key=$1 seed_dir="$proj/seed.tmp" sibling_slug sibling_dir sibling_key seed_code relative moved= tried=0 saw_sibling=0 project_key siblings
  seed_folders=
  seed_failure=
  project_key=$(read_file "$proj/project-key")
  siblings=$(list_seed_siblings "$slug" "$install_key" "$project_key")
  [ -n "$siblings" ] || return 0
  if ! check_filesystem_clones_files "$work"; then
    say "not seeded from another copy of this project: this runner's disk cannot clone files (copy-on-write), and a plain copy would take more space than installing"
    return 0
  fi
  while IFS= read -r sibling_slug; do
    [ -n "$sibling_slug" ] || continue
    [ "$killed" -eq 1 ] && return 0
    saw_sibling=1
    sibling_dir="$work/p/$sibling_slug"
    check_copy_has_live_exec "$sibling_dir" && continue
    try_take_lock "$sibling_dir/lock" "$sibling_dir/jobs" 0 || continue
    tried=1
    # The lock is the sibling's guarantee that its dependencies step is not running; its key is read again under it (a step that failed meanwhile removed it).
    sibling_key=$(read_file "$sibling_dir/deps.hash")
    if [ -n "$sibling_key" ]; then
      clone_sibling_folders "$sibling_slug" "$seed_dir"
      seed_code=$?
    else
      seed_code=1
    fi
    release_own_lock "$sibling_dir/lock"
    break
  done <<< "$siblings"
  if [ "$tried" -eq 0 ]; then
    [ "$saw_sibling" -eq 0 ] || say "not seeded from another copy of this project: they are all busy right now"
    return 0
  fi
  if [ "$seed_code" -eq 0 ]; then
    while IFS= read -r relative; do
      [ -n "$relative" ] || continue
      if ! mkdir -p "$(dirname "$tree/$relative")" || ! mv "$seed_dir/$relative" "$tree/$relative"; then
        seed_failure="moving $relative into place failed"
        seed_code=1
        break
      fi
      moved="$moved$relative"$'\n'
    done <<< "$seed_folders"
  fi
  if [ "$seed_code" -ne 0 ]; then
    while IFS= read -r relative; do
      [ -n "$relative" ] && remove_path_even_if_read_only "$tree/$relative"
    done <<< "$moved"
    remove_path_even_if_read_only "$seed_dir"
    [ -n "$seed_failure" ] && say "could not seed this copy from the copy $sibling_slug ($seed_failure): the dependencies are installed from scratch"
    return 0
  fi
  remove_path_even_if_read_only "$seed_dir"
  # The blocks of what was cloned are the source's too from now on: the prune must know (`check_copy_shares_blocks`).
  local origin
  origin=$(read_file "$sibling_dir/seeded-from")
  printf '%s\n' "${origin:-$sibling_slug}" > "$proj/seeded-from"
  : > "$sibling_dir/seed-shared" 2> /dev/null
  local folder_count
  folder_count=$(printf '%s' "$seed_folders" | grep -c '')
  if [ "$sibling_key" = "$install_key" ]; then
    printf '%s\n' "$install_key" > "$proj/deps.hash"
    say "seeded from the copy $sibling_slug of this project: $folder_count folder$([ "$folder_count" -eq 1 ] || echo s) cloned; its dependencies are the same, so the dependencies step is skipped"
  else
    say "seeded from the copy $sibling_slug of this project: $folder_count folder$([ "$folder_count" -eq 1 ] || echo s) cloned; its dependencies differ, so the dependencies step still runs on top"
  fi
  return 0
}

# The group of copies whose disk blocks come from one clone: the copy the blocks first came from. A seeded copy names it (`seeded-from`); the copy it came from has `seed-shared` and is the group's own name. Nothing for a copy that took
# part in no seed. $1 = work dir, $2 = slug.
get_copy_seed_group() {
  local origin
  origin=$(read_file "$1/p/$2/seeded-from")
  if [ -n "$origin" ]; then
    printf '%s\n' "$origin"
  elif [ -f "$1/p/$2/seed-shared" ]; then
    printf '%s\n' "$2"
  fi
}

# Does copy $2 (under work dir $1) share disk blocks with another copy that is still there — a clone of it, the one it was cloned from, or another clone of that? Removing such a copy frees only the blocks it holds alone, while `du` counts all of them,
# so the free-space prune does not take a removal that gave little back as a sign that the disk is not following.
check_copy_shares_blocks() {
  local group copy_dir other_slug
  group=$(get_copy_seed_group "$1" "$2")
  [ -n "$group" ] || return 1
  for copy_dir in "$1"/p/*/; do
    [ -d "$copy_dir" ] || continue
    other_slug=$(basename "$copy_dir")
    [ "$other_slug" != "$2" ] || continue
    [ "$(get_copy_seed_group "$1" "$other_slug")" = "$group" ] && return 0
  done
  return 1
}

# How many copies of a list of seed groups (one per line, the group of each copy that has one: `get_copy_seed_group`) share disk blocks with another: those whose group has two members or more. One pass over a list that the caller built while it was
# reading the copies anyway — `check_copy_shares_blocks` per copy would walk every copy for each (a probe of 30 clones: ~2,700 forks, on the path of every run).
count_copies_in_shared_groups() {
  printf '%s' "$1" | sort | uniq -c | awk '$1 >= 2 { total += $1 } END { print total + 0 }'
}

# Is seed group $2 held by two copies or more in the list $1 (one group per line)?
check_group_is_shared() {
  [ "$(printf '%s' "$1" | grep -Fxc -- "$2")" -ge 2 ]
}

# ─────────────────────────── what a copy is given: a number, a port block, a TMPDIR, a Simulator ───────────────────────────

# The index lock: `tmp/index.lock`, made and broken by the project lock's helpers like the prune lock (`acquire_prune_lock`) — here with no job, a short age limit (it is held for a moment: a holder that has been
# at it for minutes is gone whatever its pid says), and a wait of index_lock_wait_sec at most. Fails when it could not be had.
acquire_index_lock() {
  mkdir -p "$1/tmp" 2> /dev/null
  wait_for_lock_file "$1/tmp/index.lock" "$index_lock_wait_sec" "$index_lock_max_age_min"
}

# Give the index lock back — only if it is still this process's own.
release_index_lock() {
  release_own_lock "$1/tmp/index.lock"
}

# Sets copy_index: the number of this job's project copy (`p/<slug>/index`), given once — the lowest below max_copy_indexes that no other copy under p/ holds (a copy moved aside to `p/.trash-*` is not under p/*:
# its number is free) — and kept as long as the copy lives, so the port block, the TMPDIR and the Simulator device are the same for every job of the copy (an app built for a Metro port stays installed). A new copy
# starts with an empty TMPDIR. Empty when none could be given (every number taken, or the lock not had): said, and the job runs without a port block and a TMPDIR of its own. The caller holds the project lock.
ensure_copy_index() {
  copy_index=
  local recorded
  recorded=$(read_file "$proj/index")
  case $recorded in
    '' | *[!0-9]*) ;;
    *)
      if [ "$((10#$recorded))" -lt "$max_copy_indexes" ]; then
        copy_index=$((10#$recorded))
        return 0
      fi
      ;;
  esac
  if ! acquire_index_lock "$work"; then
    say "no port block and no TMPDIR of its own for this job: the number of this project's copy could not be given (the lock is held)"
    return 0
  fi
  local taken=" " index_file other_index candidate=0
  for index_file in "$work"/p/*/index; do
    [ -f "$index_file" ] || continue
    other_index=$(read_file "$index_file")
    case $other_index in '' | *[!0-9]*) continue ;; esac
    taken="$taken$((10#$other_index)) "
  done
  while [ "$candidate" -lt "$max_copy_indexes" ]; do
    case $taken in
      *" $candidate "*) candidate=$((candidate + 1)) ;;
      *) break ;;
    esac
  done
  if [ "$candidate" -ge "$max_copy_indexes" ]; then
    release_index_lock "$work"
    say "no port block and no TMPDIR of its own for this job: all $max_copy_indexes numbers of project copies are taken"
    return 0
  fi
  # What an earlier copy of this number left in its TMPDIR is set aside (an instant rename) under the lock and removed after it: a TMPDIR can hold hundreds of thousands of files, and a lock held for their removal would keep every
  # other copy from being given a number meanwhile.
  set_aside_tmpdir "$work" "$candidate"
  local aside_dir=$tmpdir_set_aside
  if ! { printf '%s\n' "$candidate" > "$proj/index.tmp.$$" && mv "$proj/index.tmp.$$" "$proj/index"; } 2> /dev/null; then
    rm -f "$proj/index.tmp.$$"
    release_index_lock "$work"
    [ -z "$aside_dir" ] || remove_path_even_if_read_only "$aside_dir"
    say "no port block and no TMPDIR of its own for this job: the number of this project's copy could not be written down"
    return 0
  fi
  release_index_lock "$work"
  [ -z "$aside_dir" ] || remove_path_even_if_read_only "$aside_dir"
  copy_index=$candidate
}

# Set the TMPDIR `<work>/t/$2` aside by one rename, to `t/.gone-<pid>-<number>-<random>`; sets tmpdir_set_aside to the new path (empty when there was none, or the rename failed — then the next copy of the number wipes it).
# The caller removes the folder AFTER it has given the index lock back; a caller that is cut off leaves it for the prune (`remove_finished_tmpdir_removals`). The index lock of work dir $1 must be held.
set_aside_tmpdir() {
  tmpdir_set_aside=
  [ -d "$1/t/$2" ] || return 0
  local aside_dir="$1/t/.gone-$$-$2-$RANDOM"
  mv "$1/t/$2" "$aside_dir" 2> /dev/null && tmpdir_set_aside=$aside_dir
  return 0
}

# Remove the TMPDIRs that a removal set aside and was cut off before it had removed (`t/.gone-<pid>-…`): those whose process is gone. One whose process lives is being removed by it.
remove_finished_tmpdir_removals() {
  local gone_dir rest
  for gone_dir in "$1"/t/.gone-*; do
    [ -e "$gone_dir" ] || continue
    rest=${gone_dir##*/.gone-}
    check_runner_pid_alive "${rest%%-*}" && continue
    remove_path_even_if_read_only "$gone_dir"
  done
  return 0
}

# The slug of the project copy that holds number $2 (`p/<slug>/index`) under work dir $1; nothing when no copy does.
read_slug_of_copy_index() {
  local index_file recorded owner
  for index_file in "$1"/p/*/index; do
    [ -f "$index_file" ] || continue
    recorded=$(read_file "$index_file")
    case $recorded in '' | *[!0-9]*) continue ;; esac
    [ "$((10#$recorded))" -eq "$((10#$2))" ] || continue
    owner=${index_file%/index}
    printf '%s\n' "${owner##*/}"
    return 0
  done
  return 0
}

# Remove, from the TMPDIR of every project copy of work dir $1, the files and links not modified for tmpdir_keep_days, then the empty folders of that age (a chain of them goes a level per run). A copy that is busy (a job
# runs or waits, results not fetched, ...) is not touched. Going by age keeps a fresh file even if a job is given the copy at that very moment. A TMPDIR no copy holds the number of (its copy was removed) is swept too.
sweep_idle_tmpdirs() {
  local work_dir=$1 tmp_dir tmp_number owner_slug
  for tmp_dir in "$work_dir"/t/*/; do
    [ -d "$tmp_dir" ] || continue
    tmp_dir=${tmp_dir%/}
    tmp_number=${tmp_dir##*/}
    case $tmp_number in '' | *[!0-9]*) continue ;; esac
    owner_slug=$(read_slug_of_copy_index "$work_dir" "$tmp_number")
    if [ -n "$owner_slug" ] && check_copy_is_busy "$work_dir" "$owner_slug"; then
      continue
    fi
    # A killed `pod install`, or any extractor of a read-only archive, leaves read-only folders (CocoaPods' xcframeworks): their files could not be removed. `chmod` leaves the times alone, so the ages hold.
    find "$tmp_dir" -mindepth 1 -type d -mtime +"$tmpdir_keep_days" ! -perm -u+w -exec chmod u+w {} + 2> /dev/null
    find "$tmp_dir" -mindepth 1 \( -type f -o -type l \) -mtime +"$tmpdir_keep_days" -exec rm -f {} + 2> /dev/null
    find "$tmp_dir" -mindepth 1 -depth -type d -empty -mtime +"$tmpdir_keep_days" -exec rmdir {} + 2> /dev/null
  done
  return 0
}

# What an iOS job builds INTO a copy, relative paths under the tree $1, one per line: Xcode's derived data — the `ios/build` that `-derivedDataPath ios/build` (the way the projects build) and `expo run:ios` write, and an `ios/DerivedData`.
# Of any app folder of a monorepo; the walk never enters `.git`, `node_modules` or `Pods`. NOT all of `ios/build` is derived data: its `generated` folder (`build_data_kept_name`) is where `pod install` writes the sources of the codegen
# pods (React Native 0.74+ podspecs point at `build/generated/ios/…`), part of the native project that `Pods.xcodeproj` refers to — a build with a copy's `pod install` skipped (a prebuild marker that still matches) fails without it.
list_build_data_folders() {
  (cd "$1" && find . -maxdepth "$build_data_find_depth" \( -name .git -o -name node_modules -o -name Pods \) -prune -o \( -path '*/ios/build' -o -path '*/ios/DerivedData' \) -type d -print -prune 2> /dev/null)
}

# Does the copy $1's manifest — every file the main box sent, tracked or not ignored — list the path $2 (relative), or a file inside it? Then it is, or holds, sources: never build data. A copy with no manifest has had no stage applied: nothing is known of it.
check_manifest_lists_files_in() {
  [ -f "$1/manifest" ] || return 0
  awk -v path="$2" -v prefix="$2/" '$0 == path || index($0, prefix) == 1 { found = 1; exit } END { if (found) exit 0; exit 1 }' "$1/manifest"
}

# The entries of the real folder $1 (an `ios/build`) that are derived data, one name per line: everything in it but `generated` (`build_data_kept_name`) and links (never followed).
list_derived_data_entries() {
  local entry name
  for entry in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$entry" ] && [ ! -L "$entry" ] || continue
    name=${entry##*/}
    [ "$name" = "$build_data_kept_name" ] || printf '%s\n' "$name"
  done
}

# Write the measured size of a copy into its figure file $1 (KiB $2), atomically: the one write both `measure-copies` and a trim make.
write_copy_size_kb() {
  { printf '%s\n' "$2" > "$1.tmp.$$" && mv "$1.tmp.$$" "$1"; } 2> /dev/null
}

# The figure of copy folder $1 (`size-kb`) goes down by $2 KiB (not below 0) — what a trim took out of it. A copy with no figure, or with a damaged one, is left as it is: a missing figure stays missing (a short-disk prune reads it as
# «cannot tell», and an invented one would let it judge). The figure matters to the free-space prune's no-progress guard (it needs the copies' sizes), and to the biggest copies a refusal names.
lower_copy_size_kb() {
  local size_file="$1/size-kb" size_kb
  [ -f "$size_file" ] || return 0
  size_kb=$(read_file "$size_file")
  case $size_kb in '' | *[!0-9]*) return 0 ;; esac
  if [ "$size_kb" -gt "$2" ]; then size_kb=$((size_kb - $2)); else size_kb=0; fi
  write_copy_size_kb "$size_file" "$size_kb"
}

# Rename folder $1 to path $2, a name that does not exist yet, on the same filesystem: instant, whatever the folder holds. A folder without write permission cannot move to another parent (the rename rewrites its `..`) and a read-only
# parent cannot give it up: they are made writable first, as every removal here does.
move_folder_aside() {
  chmod u+w "$1" 2> /dev/null
  mv "$1" "$2" 2> /dev/null && return 0
  chmod u+w "$(dirname "$1")" 2> /dev/null
  mv "$1" "$2" 2> /dev/null
}

# Remove the Xcode build data from the tree of the copy in folder $1 — it is idle (the caller looked), and not busy. A folder with a file the manifest lists in it is left whole. Under the copy's project lock, tried once, nothing is done
# but RENAMES: the lock is what a seed from this copy (`seed_new_copy`), a job of it and a `clean` ask for, and a removal of tens of GB takes minutes; an `exec` takes no lock, and must not meet a folder that is being deleted. So the idle test
# is made again under the lock (a `prepare` touches `used` before its job asks for it), each build folder is renamed out of the tree — to `build-trash.<pid>` in the copy's own folder, NOT in `tree/`: a seed carries whole `ios` folders and walks the
# tree — the note for the next job's log (`build-data-trimmed`) and the lowered figure (`size-kb`) are written, and only then the lock is given back and the trash removed. The sizes are read before the lock: they are a walk of the same folders.
# A trash a sweep left (`build-trash.<pid>` of a process that is gone) is removed by the next one (`remove_leftover_build_trash`).
trim_copy_build_data() {
  local copy_dir=$1 folders relative unit entries entry is_split candidates= candidate folder_kb removed_kb=0 trimmed= trash_dir="$1/build-trash.$$" trash_count=0
  [ -d "$copy_dir/tree" ] || return 0
  folders=$(list_build_data_folders "$copy_dir/tree")
  [ -n "$folders" ] || return 0
  while IFS= read -r relative; do
    relative=${relative#./}
    [ -n "$relative" ] && check_relative_path "$relative" || continue
    [ -d "$copy_dir/tree/$relative" ] && [ ! -L "$copy_dir/tree/$relative" ] || continue
    # What goes is a UNIT: an `ios/DerivedData` whole, but of an `ios/build` every entry except `generated` — each looked at by itself (a sent file in one keeps that one), each sized by itself.
    is_split=0
    entries=
    case $relative in
      */ios/build | ios/build)
        is_split=1
        entries=$(list_derived_data_entries "$copy_dir/tree/$relative")
        [ -n "$entries" ] || continue
        ;;
    esac
    while IFS= read -r entry; do
      if [ "$is_split" -eq 1 ]; then unit="$relative/$entry"; else unit=$relative; fi
      check_manifest_lists_files_in "$copy_dir" "$unit" && continue
      folder_kb=$(du -sk "$copy_dir/tree/$unit" 2> /dev/null | awk '{ print $1 }')
      case $folder_kb in '' | *[!0-9]*) folder_kb=0 ;; esac
      candidates="$candidates$folder_kb"$'\t'"$relative"$'\t'"$unit"$'\n'
    done <<< "$entries"
  done <<< "$folders"
  [ -n "$candidates" ] || return 0
  try_take_lock "$copy_dir/lock" "$copy_dir/jobs" 0 || return 0
  if [ -z "$(find "$copy_dir/used" -maxdepth 0 -mmin +"$((build_data_keep_hours * 60))" 2> /dev/null)" ] || check_copy_has_live_exec "$copy_dir" || ! mkdir -p "$trash_dir" 2> /dev/null; then
    release_own_lock "$copy_dir/lock"
    return 0
  fi
  while IFS=$'\t' read -r folder_kb relative unit; do
    [ -n "$unit" ] || continue
    if move_folder_aside "$copy_dir/tree/$unit" "$trash_dir/$trash_count"; then
      trash_count=$((trash_count + 1))
      removed_kb=$((removed_kb + folder_kb))
      # The note names the folder, once, whatever number of its entries went.
      case ", $trimmed, " in
        *", $relative, "*) ;;
        *) trimmed="$trimmed${trimmed:+, }$relative" ;;
      esac
    fi
  done <<< "$candidates"
  if [ -n "$trimmed" ]; then
    printf '%s\n' "$trimmed" > "$copy_dir/build-data-trimmed"
    lower_copy_size_kb "$copy_dir" "$removed_kb"
  fi
  release_own_lock "$copy_dir/lock"
  remove_path_even_if_read_only "$trash_dir"
}

# Remove the trash of build data (`p/<slug>/build-trash.<pid>`) that a trim was cut off in the middle of removing: those whose process is gone. One whose process lives is being removed by it.
remove_leftover_build_trash() {
  local trash_dir trash_pid
  for trash_dir in "$1"/p/*/build-trash.*; do
    [ -e "$trash_dir" ] || continue
    trash_pid=${trash_dir##*.}
    case $trash_pid in '' | *[!0-9]*) continue ;; esac
    check_runner_pid_alive "$trash_pid" && continue
    remove_path_even_if_read_only "$trash_dir"
  done
  return 0
}

# The Xcode build data of every copy that nobody used for build_data_keep_hours and that is not in use (`check_copy_is_busy`: a lock, an exec, a job that waits or runs or just ended or is being submitted).
trim_idle_build_data() {
  local work_dir=$1 used_file copy_slug
  while IFS= read -r used_file; do
    copy_slug=$(basename "$(dirname "$used_file")")
    check_copy_is_busy "$work_dir" "$copy_slug" && continue
    trim_copy_build_data "$work_dir/p/$copy_slug"
  done < <(find "$work_dir/p" -mindepth 2 -maxdepth 2 -name used -type f -mmin +"$((build_data_keep_hours * 60))" 2> /dev/null)
  return 0
}

# What the sweep of idle copies does: the stale files of their TMPDIRs, and the Xcode build data of the copies that nobody used for a day.
sweep_idle_copies() {
  sweep_idle_tmpdirs "$1"
  remove_leftover_build_trash "$1"
  trim_idle_build_data "$1"
}

cmd_sweep_tmpdirs() {
  sweep_idle_copies "$1"
}

# Is it time to sweep the TMPDIRs of work dir $1 - the stamp `$1/tmpdir-sweep.at` is missing, or older than $2 minutes? When it is, the stamp is touched BEFORE the sweep starts, so that two callers at once start one.
take_tmpdir_sweep_turn() {
  local stamp="$1/tmpdir-sweep.at"
  if [ -f "$stamp" ] && [ -z "$(find "$stamp" -maxdepth 0 -mmin +"$2" 2> /dev/null)" ]; then
    return 1
  fi
  touch "$stamp"
}

# `prepare` sweeps the TMPDIRs of idle copies detached, unless it ran in the last tmpdir_sweep_interval_hours: a walk over a TMPDIR of hundreds of thousands of files is not something a submit waits for.
start_tmpdir_sweep_if_due() {
  [ -d "$1/t" ] || return 0
  take_tmpdir_sweep_turn "$1" "$((tmpdir_sweep_interval_hours * 60))" || return 0
  start_detached_run "$1" sweep-tmpdirs
}

# `$jd/runner-env`: the variables the runner gives every step of this job, one `NAME=VALUE` per line — TMPDIR (made here), REMOTE_RUN_PORT_BASE (the job owns this port and the 99 after it) and, once the job's own Simulator
# device is booted, REMOTE_RUN_IOS_SIMULATOR_UDID. Without a number for the copy there are no TMPDIR and no port block (a TMPDIR that cannot be made leaves only the port block), but the device's id is still given. `exec` gets none of them: it takes no lock and may run beside a job of its own copy.
write_runner_env() {
  : > "$jd/runner-env"
  local tmp_dir=
  if [ -n "$copy_index" ]; then
    tmp_dir="$work/t/$copy_index"
    if ! mkdir -p "$tmp_dir" 2> /dev/null; then
      say "no TMPDIR of its own for this job: $tmp_dir cannot be made"
      tmp_dir=
    fi
  fi
  {
    [ -z "$tmp_dir" ] || printf 'TMPDIR=%s\n' "$tmp_dir"
    # The port block does not depend on the folder: a full disk (where `mkdir` fails) is no reason for two jobs to fall back to the same default ports.
    [ -z "$copy_index" ] || printf 'REMOTE_RUN_PORT_BASE=%s\n' "$((port_base_start + port_block_size * copy_index))"
    # The device does not depend on the copy's number: a job that was given none (the index lock was not had, all numbers are taken) still knows its own device, or the guard and the tests would fall back to whichever is booted.
    [ -z "$ios_udid" ] || printf 'REMOTE_RUN_IOS_SIMULATOR_UDID=%s\n' "$ios_udid"
  } > "$jd/runner-env"
}

# The job's own -e lines, one per line (also a last line without a newline).
print_job_env_lines() {
  local env_line
  [ -s "$jd/env" ] || return 0
  while IFS= read -r env_line || [ -n "$env_line" ]; do printf '%s\n' "$env_line"; done < "$jd/env"
}

# The lines of `$jd/runner-env` of one kind: `tmpdir` (TMPDIR, which the job's own -e may take back: it comes BEFORE them) or `vars` (REMOTE_RUN_*, which it may not: AFTER them).
print_runner_env_lines() {
  local env_line
  [ -s "$jd/runner-env" ] || return 0
  while IFS= read -r env_line || [ -n "$env_line" ]; do
    case $env_line in
      TMPDIR=*) [ "$1" = tmpdir ] && printf '%s\n' "$env_line" ;;
      REMOTE_RUN_*) [ "$1" = vars ] && printf '%s\n' "$env_line" ;;
    esac
  done < "$jd/runner-env"
  return 0
}

# Export the runner's lines of one kind (see print_runner_env_lines) in the step that is being set up.
export_runner_env_lines() {
  local env_line
  while IFS= read -r env_line; do export "$env_line"; done < <(print_runner_env_lines "$1")
}

# bash -c <command> in <directory>, with the job's -e variables, output into the log; sets step_code. Runs as a child so a
# SIGTERM to the job (the `killed` flag) does not abandon it half-way.
run_step() {
  local directory=$1
  local command_text=$2
  # A TERM that reached the job before this point (it sets `killed`) went to the job alone: a step that is forked now was not in the group yet, so it would run its whole course - to the watchdog's SIGKILL after its grace, with
  # the job's Simulator device still booted. Measured in a unit case on a loaded box: this fork came up to ~1.5 s after the TERM. The step is not started then; its code is that of a TERM. (A TERM in the microseconds between
  # this check and the fork can still miss the step - the same loss as before, a window that small.) The same on the login-session path: a request that is written with `go` starts the agent's command, and the `kill` the loop
  # writes comes a poll later.
  if [ "$killed" -eq 1 ]; then
    step_code=143
    return 0
  fi
  if gui_step_uses_agent; then
    gui_run_step "$directory" "$command_text"
    return 0
  fi
  (
    cd "$directory" || exit 126
    LC_ALL=$job_locale
    export LC_ALL
    export_runner_env_lines tmpdir
    if [ -s "$jd/env" ]; then
      while IFS= read -r env_line; do export "$env_line"; done < "$jd/env"
    fi
    export_runner_env_lines vars
    exec bash -c "$command_text"
  ) < /dev/null &
  local step_pid=$!
  # Who the command step is, for the watch of a lost simulator (`list_job_command_processes`).
  printf '%s\n' "$step_pid" > "$jd/step.pid"
  keep_awake_while "$step_pid"
  # The notices bash prints when it reaps a signalled child ("Terminated") are not the job's output.
  { wait "$step_pid"; } 2> /dev/null
  step_code=$?
  while kill -0 "$step_pid" 2> /dev/null; do
    { wait "$step_pid"; } 2> /dev/null
    step_code=$?
  done
}

# A sleep that a group-wide SIGTERM does not end (and bash does not report as "Terminated").
nap() {
  ( trap '' TERM; exec sleep "$1" )
}

# The timeout: from the job's start, covering the lock wait, the install and the command. SIGTERM to the job's group, SIGKILL after the
# grace time (a process that ignores SIGTERM). It polls once a second for the cancel file instead of sleeping the whole limit: a
# sleeper that a group-wide SIGTERM (a kill) ends would look like an expired limit, and a finished job needs no process to reap.
start_watchdog() {
  local limit=$1
  local task
  task=$(read_file "$jd/task-id")
  (
    trap '' TERM
    local started=$SECONDS
    while [ $((SECONDS - started)) -lt "$limit" ]; do
      [ -f "$jd/watchdog-cancel" ] && exit 0
      nap 1
    done
    [ -f "$jd/watchdog-cancel" ] && exit 0
    touch "$jd/timeout"
    signal_job_group TERM || kill_pueue_task_of_job "$task"
    local grace_started=$SECONDS
    while [ $((SECONDS - grace_started)) -lt "$kill_grace_sec" ]; do
      [ -f "$jd/watchdog-cancel" ] && exit 0
      nap 1
    done
    hard_kill_job "$task"
  ) > /dev/null 2>&1 &
}

stop_watchdog() {
  touch "$jd/watchdog-cancel"
}

# True when "$tree/$1" has no symlink in it, so a walk that starts there stays inside the copy (the walk of the whole copy never followed a
# link either).
check_has_no_symlink() {
  local parent physical
  [ ! -L "$tree/$1" ] || return 1
  parent=$(dirname "$1")
  [ "$parent" = . ] && return 0
  physical=$(cd "$tree/$parent" 2> /dev/null && pwd -P) || return 1
  [ "$physical" = "$(cd "$tree" && pwd -P)/$parent" ]
}

# The patterns of a job's pattern file $1 (`pull.ere`, `clean-after-success.ere`: one extended regular expression per line) and the folders to walk for them, from $2 (the matching `.roots`: the fixed prefixes of the patterns).
# Sets the arrays job_patterns and job_roots. Fails when there is nothing to do: no pattern, or no root that exists in the copy with no symlink on its way. `.` among the roots (a pattern that starts with a wildcard),
# or no roots file at all (an older main box) walks the whole copy.
read_job_patterns() {
  job_patterns=()
  job_roots=()
  local pattern root
  while IFS= read -r pattern; do
    [ -n "$pattern" ] && job_patterns+=("$pattern")
  done < "$1"
  [ "${#job_patterns[@]}" -gt 0 ] || return 1
  if [ -s "$2" ]; then
    while IFS= read -r root; do
      [ -n "$root" ] || continue
      if [ "$root" = . ]; then
        job_roots=(.)
        break
      fi
      check_relative_path "$root" && [ -e "$tree/$root" ] && check_has_no_symlink "$root" && job_roots+=("$root")
    done < "$2"
    [ "${#job_roots[@]}" -gt 0 ] || return 1
  else
    job_roots=(.)
  fi
}

# Files the command created or changed that match pull.ere, kept per job. Only the folders in pull.roots are walked (the fixed prefixes of the patterns, `e2e/artifacts`): the copy also holds node_modules and every
# build folder, which a Gradle or Metro build fills with hundreds of thousands of files.
collect_artifacts() {
  [ -s "$jd/pull.ere" ] || return 0
  [ -f "$jd/start-marker" ] || return 0
  read_job_patterns "$jd/pull.ere" "$jd/pull.roots" || return 0
  local pattern candidate relative
  while IFS= read -r -d '' candidate; do
    relative=${candidate#./}
    for pattern in "${job_patterns[@]}"; do
      if [[ $relative =~ $pattern ]]; then
        mkdir -p "$jd/artifacts/$(dirname "$relative")" && cp -p "$tree/$relative" "$jd/artifacts/$relative"
        break
      fi
    done
  done < <(cd "$tree" && find "${job_roots[@]}" -name .git -prune -o -type f -newer "$jd/start-marker" -print0 2> /dev/null)
}

# A path with a `.git` component (the copy's repository) or a `node_modules` or `Pods` one (the dependencies: their step runs on the lockfile's key, not on their folder, so what is removed from there is never put back): never cleaned.
check_is_protected_path() {
  case "/$1/" in
    */.git/* | */node_modules/* | */Pods/*) return 0 ;;
  esac
  return 1
}

# Does folder $1 hold a `node_modules` or a `Pods` anywhere below it — the dependencies, which their step (keyed on the lockfile, not on the folder) would not put back? 0 = it does · 1 = it does not · 2 = `find` could not tell
# (an error, a `find` without `-quit`): the caller treats that as «holds», so a doubt keeps the folder. A `.git` is not asked about: the copy holds none below a walk root except what a build tool checked out (Xcode's Swift
# packages), which the next build fetches again.
check_folder_holds_dependencies() {
  local found
  found=$(find "$1" \( -name node_modules -o -name Pods \) -print -quit 2> /dev/null) || return 2
  [ -n "$found" ]
}

# Does pattern $1 name a folder that was kept (the array `kept_folders` of the caller) and holds path $2? A pattern that names a folder names everything below it too, so for $2 it is «kept with it»; any other pattern still applies.
check_pattern_names_kept_folder_above() {
  local kept_folder
  [ "${#kept_folders[@]}" -gt 0 ] || return 1
  for kept_folder in "${kept_folders[@]}"; do
    if [[ $2 == "$kept_folder"/* ]] && [[ $kept_folder =~ $1 ]]; then
      return 0
    fi
  done
  return 1
}

# The walk and the removals of `clean_after_success`; adds the paths it removed to its caller's `removed`.
remove_paths_named_by_clean_after_success() {
  read_job_patterns "$jd/clean-after-success.ere" "$jd/clean-after-success.roots" || return 0
  local walk_roots=() kept_folders=() root pattern candidate relative holds_code
  for root in "${job_roots[@]}"; do
    check_is_protected_path "$root" || walk_roots+=("$root")
  done
  [ "${#walk_roots[@]}" -gt 0 ] || return 0
  # The matches are listed first and removed after: a folder removed while `find` is still walking it would only make `find` complain.
  local listing="$jd/clean-after-success.list"
  (cd "$tree" && find "${walk_roots[@]}" \( -name .git -o -name node_modules -o -name Pods \) -prune -o -print0 2> /dev/null) > "$listing"
  while IFS= read -r -d '' candidate; do
    relative=${candidate#./}
    # Gone already: below a folder that was just removed (the listing has its contents too — a pattern names a folder with everything below it).
    [ -e "$tree/$relative" ] || [ -L "$tree/$relative" ] || continue
    [ "$relative" != . ] && check_relative_path "$relative" || continue
    for pattern in "${job_patterns[@]}"; do
      [[ $relative =~ $pattern ]] || continue
      check_pattern_names_kept_folder_above "$pattern" "$relative" && continue
      holds_code=1
      if [ -d "$tree/$relative" ] && [ ! -L "$tree/$relative" ]; then
        check_folder_holds_dependencies "$tree/$relative"
        holds_code=$?
      fi
      if [ "$holds_code" -eq 1 ]; then
        if remove_path_even_if_read_only "$tree/$relative"; then
          removed=$((removed + 1))
        else
          say "clean-after-success: could not remove $relative"
        fi
      else
        kept_folders+=("$relative")
        if [ "$holds_code" -eq 0 ]; then
          say "clean-after-success: kept $relative (it holds a node_modules or Pods below it, which are never removed)"
        else
          say "clean-after-success: kept $relative (it could not be searched for a node_modules or Pods below it)"
        fi
      fi
      break
    done
  done < "$listing"
  rm -f "$listing"
}

# After a job that SUCCEEDED: remove from the copy what the project's `clean-after-success:` names (a build's intermediates, tens of GB on a Mac, which the next job rebuilds anyway). Off unless the project says
# so. A pattern names a file or a folder (a folder goes whole — unless it HOLDS a `node_modules` or `Pods` anywhere below it, like `ios` over `ios/Pods`: then it is kept whole, the other patterns still apply inside it, and the log
# says so), inside the copy only: the walk starts from the patterns' fixed prefixes, a root with a symlink on its way is skipped, a root inside `.git`, `node_modules` or `Pods` is dropped and those folders are pruned from the
# walk, the walk is NUL-separated (a name with a newline in it is one name, never two lines) and a path is removed only if `find` listed it, and a symlink goes as the link. Read-only folders are handled like the prune does.
# The lock is still held, so no other job of the project sees the tree half-cleaned. Always says in the job's log how many paths went (0 included), and which were kept or would not go.
clean_after_success() {
  [ -s "$jd/clean-after-success.ere" ] || return 0
  local removed=0
  remove_paths_named_by_clean_after_success
  say "clean-after-success: removed $removed path$([ "$removed" -eq 1 ] || echo s) of the copy"
  return 0
}

# The job's own Simulator device (`needs-ios` jobs only): made or reused and booted by a step (`cmd_ios_device`), its UDID handed on as REMOTE_RUN_IOS_SIMULATOR_UDID through `runner-env`. Sets ios_udid; empty when the job
# has none — a runner without a passing iOS check that names a device type (a hand-made one, a Mac whose check failed), or a step that failed: said in the log, and the job runs on, without the variable.
prepare_job_simulator() {
  ios_udid=
  [ -f "$jd/needs-ios" ] || return 0
  read_runner_state
  if ! check_runner_gives_job_devices; then
    say "no simulator of its own for this job: this runner has no passing iOS check that names a device type, so REMOTE_RUN_IOS_SIMULATOR_UDID is not set and the job shares the simulators that are there"
    return 0
  fi
  set_phase simulator
  say "preparing the simulator of this project's copy ($ios_device_prefix$slug)"
  ios_device_step_started=1
  run_step "$tree" "bash $(quote_word "$(get_script_path)") ios-device $(quote_word "$work") $(quote_word "$slug") $(quote_word "$job")"
  if [ "$step_code" -ne 0 ]; then
    say "the simulator of this project's copy could not be prepared (exit $step_code, see above): REMOTE_RUN_IOS_SIMULATOR_UDID is not set for this job"
    return 0
  fi
  ios_udid=$(read_file "$jd/ios-udid")
  if ! check_is_udid "$ios_udid"; then
    ios_udid=
    say "the simulator step left no usable device id: REMOTE_RUN_IOS_SIMULATOR_UDID is not set for this job"
  fi
}

# At the end of the job, before its lock goes (also after a kill or a timeout): the job's Simulator device is shut down, as a step, bounded — it frees the memory the next job needs. It is the first thing `finish_job` does after
# the watchdog is stopped, so a kill finds the job here soonest, and `kill_job` gives a job in this phase the time the step is bounded by before it SIGKILLs the group. A command that ignores the TERM for the whole grace is
# SIGKILLed before the job gets here, and its device stays booted. `killed` is clear for the step: a job that was killed still shuts its device down.
shutdown_job_simulator() {
  [ "$ios_device_step_started" -eq 1 ] || return 0
  ios_device_step_started=0
  local udid was_killed=$killed
  # The device the step pinned for this job (`$jd/ios-udid`, written before it booted it — so a boot that failed is shut down too); none pinned, nothing to shut down: never the copy's record, which may name another device by now.
  udid=$(read_file "$jd/ios-udid")
  check_is_udid "$udid" || return 0
  # The phase tells a `kill` that is about to SIGKILL the group that this step is under way (`kill_job` waits for it).
  set_phase simulator-off
  # A TERM that reaches the job from here on must neither set `killed` (the gui path would write `kill` to the agent, which stops the step) nor end the step's process (the daemon path: the step inherits the ignored signals).
  # The signals are ignored FIRST and `killed` cleared after: a TERM between the two lines would set it, and `run_step` starts no step once it is set - the device would stay booted.
  trap '' TERM INT HUP
  killed=0
  run_step "$tree" "bash $(quote_word "$(get_script_path)") ios-device-shutdown $(quote_word "$work") $(quote_word "$slug") $(quote_word "$udid")"
  trap 'killed=1' TERM INT HUP
  killed=$was_killed
}

# The job's result, final: its stage goes, the phase it leaves is $2, its finish time and its exit code $1 are written (the exit file last: it is what `wait`, `status` and `kill` read as «over»).
record_job_end() {
  rm -rf "$stage"
  # The phase BEFORE the exit file: a reader that finds the result must find `cleaning` with it (`check_lock_is_stale` takes an `exit` for «the holder is gone» only when the phase is not `cleaning`).
  set_phase "$2"
  date +%s > "$jd/finished-at"
  # The copy's mark of use means its last ACTIVITY: a job that queued and ran for hours must not leave its copy looking as old as its submit (the first one a short disk would remove, results and all).
  touch "$proj/used"
  printf '%s\n' "$1" > "$jd/exit.tmp" && mv "$jd/exit.tmp" "$jd/exit"
}

finish_job() {
  local code=$1
  # First: the watch must not judge a job whose command is over (its device is shut down next).
  stop_simulator_watch
  if [ -f "$jd/simulator-lost" ]; then
    code=125
    say "the job was stopped because its iOS Simulator was lost: $(read_file "$jd/simulator-lost")"
  elif [ -f "$jd/timeout" ]; then
    code=124
    say "timed out after ${timeout_sec}s"
  elif [ "$killed" -eq 1 ]; then
    code=137
    say "job killed"
  fi
  stop_watchdog
  shutdown_job_simulator
  set_phase collecting
  collect_artifacts
  if [ "$code" -eq 0 ] && [ -s "$jd/clean-after-success.ere" ]; then
    # Only a job that succeeded (its final code, after a timeout or a kill have had their say), and only after its results are collected: nothing a `pull:` names is lost to this. Its result is final already, so it is written
    # BEFORE the removal (minutes, for tens of GB): a `kill`, a lost lease or the hub's cut meanwhile finds the job ended and cannot turn one that worked into 137, and a caller waiting for the result does not wait for the removal.
    # The project lock stays held until the removal is over, so no other job of the project (and no `clean`) sees the tree half-cleaned.
    # Said BEFORE the result is written, so a foreground run (which streams the log until the result appears) shows it; the count that follows the removal is in the job's log on the runner.
    say "clean-after-success: removing what the project names from the copy now (the result is final; the count follows in the job's log)"
    record_job_end "$code" cleaning
    clean_after_success
    touch "$proj/used"
    release_lock
    set_phase done
  else
    release_lock
    record_job_end "$code" done
  fi
  # Its result is written and its lock is given back: the next job of the project may take a slot now. Last, so that a job added at this moment either was stashed before this looks or finds this one ended.
  enqueue_idle_stashed_of_project "$proj"
  exit "$code"
}

cmd_job() {
  set_paths "$1" "$2" "$3"
  exec >> "$jd/log" 2>&1
  printf '%s\n' "$$" > "$jd/pid"
  date +%s > "$jd/started-at"
  set_phase starting
  killed=0
  trap 'killed=1' TERM INT HUP
  # Pueue starts the task before the adder has written its id down.
  local id_wait_started=$SECONDS
  while [ ! -s "$jd/task-id" ] && [ $((SECONDS - id_wait_started)) -lt "$task_id_wait_sec" ]; do
    sleep 0.1
  done
  timeout_sec=$(read_file "$jd/timeout-sec")
  [ -n "$timeout_sec" ] || timeout_sec=$default_timeout_sec
  local limit_sec=$timeout_sec
  local queued_at
  queued_at=$(read_file "$jd/queued-at")
  case $queued_at in
    '' | *[!0-9]*) ;;
    *) limit_sec=$((timeout_sec - ($(date +%s) - queued_at))) ;;
  esac
  if [ "$limit_sec" -le 0 ]; then
    touch "$jd/timeout"
    say "its time limit ran out while it was queued"
    finish_job 124
  fi
  start_watchdog "$limit_sec"

  # The session may have ended while the job waited in the queue.
  if gui_job_needs_session && ! gui_agent_alive; then
    say "$(gui_refusal_text)"
    finish_job 125
  fi

  set_phase waiting-lock
  acquire_lock || finish_job 137
  if [ -f "$proj/build-data-trimmed" ]; then
    say "the Xcode build data of this copy ($(read_file "$proj/build-data-trimmed")) was removed after it had been idle for $build_data_keep_hours hours: an iOS build here starts from scratch"
    rm -f "$proj/build-data-trimmed"
  fi
  # This job alone is working in the copy now: a seed that an earlier job was cut off in the middle of is not wanted. A copy no job has applied a stage to yet is new (the manifest is the stage's last step).
  remove_path_even_if_read_only "$proj/seed.tmp"
  local is_new_copy=0
  [ -f "$proj/manifest" ] || is_new_copy=1

  ensure_copy_index
  write_runner_env

  set_phase syncing
  sync_tree || { say "applying the files failed"; finish_job 125; }
  persist_project_key

  local subfolder
  subfolder=$(read_file "$jd/subfolder")
  check_relative_path "$subfolder" || { say "bad subfolder"; finish_job 125; }
  [ "$killed" -eq 1 ] && finish_job 137

  local install_command install_key
  install_command=$(read_file "$jd/install-command")
  install_key=$(read_file "$jd/install-key")
  if [ "$is_new_copy" -eq 1 ] && [ -n "$install_command" ]; then
    set_phase seeding
    seed_new_copy "$install_key"
    set_phase syncing
    [ "$killed" -eq 1 ] && finish_job 137
  fi
  if [ -n "$install_command" ] && [ "$(read_file "$proj/deps.hash")" != "$install_key" ]; then
    set_phase deps
    say "installing dependencies: $install_command"
    local step_log_offset
    step_log_offset=$(wc -c < "$jd/log" | tr -d ' ')
    run_step "$tree" "$install_command"
    if [ "$step_code" -ne 0 ]; then
      rm -f "$proj/deps.hash"
      echo deps > "$jd/failed-step"
      say "the dependencies step failed with exit code $step_code"
      describe_failed_step "$step_log_offset"
      finish_job 125
    fi
    printf '%s\n' "$install_key" > "$proj/deps.hash"
  fi
  [ "$killed" -eq 1 ] && finish_job 137

  # The Simulator device comes after the dependencies (the project's own install may use the system's), and its UDID is the one variable written after them.
  prepare_job_simulator
  write_runner_env
  [ "$killed" -eq 1 ] && finish_job 137

  touch "$jd/start-marker"
  set_phase running
  start_simulator_watch
  run_step "$tree/$subfolder" "$(read_file "$jd/cmd")"
  finish_job "$step_code"
}

# ─────────────────────────── exec ───────────────────────────

# The exit hook of `exec`: its marker goes, and the copy's mark of use is fresh (the command may have run for hours; the copy is not the least recently used one for that).
end_exec_use() {
  rm -f "$exec_marker"
  touch "$proj/used" 2> /dev/null
}

cmd_exec() {
  set_paths "$1" "$2" ""
  local subfolder=$3
  local lease_sec
  lease_sec=$(ms_to_sec "$4")
  shift 4
  check_relative_path "$subfolder" || die "bad subfolder"
  # `exec` takes no lock and leaves no job folder, so this marker is what tells a prune the copy is in use for as long as the command runs (it is written BEFORE the copy is looked at: a
  # prune that moves the copy aside after that finds the marker, and one that did so before leaves no folder to write it in). The exit hook removes it and counts the end as use.
  exec_marker="$proj/exec.$$"
  { printf '%s\n' "$$" > "$exec_marker"; } 2> /dev/null || die "the runner has no copy of this project yet (run a command first)"
  trap 'end_exec_use' EXIT
  [ -d "$tree/$subfolder" ] || die "the runner has no copy of this project yet (run a command first)"
  touch "$proj/used"
  exec 3<&0
  # Own process group, so the lease can stop the command and everything it started.
  set -m
  ( cd "$tree/$subfolder" && LC_ALL=$job_locale && export LC_ALL && exec bash -c "$*" ) < /dev/null &
  local exec_pid=$!
  keep_awake_while "$exec_pid"
  set +m
  (
    if ! watch_lease "$lease_sec"; then
      kill -TERM -- "-$exec_pid" 2> /dev/null
      local grace_started=$SECONDS
      while kill -0 "$exec_pid" 2> /dev/null && [ $((SECONDS - grace_started)) -lt "$kill_grace_sec" ]; do
        sleep 0.2
      done
      kill -KILL -- "-$exec_pid" 2> /dev/null
    fi
  ) &
  local watcher_pid=$!
  wait "$exec_pid"
  local exec_code=$?
  stop_background_job "$watcher_pid"
  # The command's own code, said out loud: ssh reports 255 for ITS failures, and a command that really exits 255 (ssh and adb do) would
  # look like a lost connection. The marker (RS, the name, the code, a newline) is the last thing on stderr; the CLI takes it out of what it
  # shows. A session that dies before it has none, which is how a lost connection is told from a command that exited 255.
  printf '\036remote-run-exit:%s\n' "$exec_code" >&2
  exit "$exec_code"
}

# ─────────────────────────── jobs / pueue passthrough ───────────────────────────

# One JSON object per job: {"id", "facts": "k=v;k=v", "meta": <meta.json>} — everything `ls` and `status` show, in one call.
cmd_jobs() {
  local work_dir=$1
  local only_slug=${2:-}
  local first=1
  local meta job_dir
  printf '['
  for meta in "$work_dir"/p/${only_slug:-*}/jobs/*/meta.json; do
    [ -f "$meta" ] || continue
    job_dir=$(dirname "$meta")
    set_paths "$work_dir" "$(basename "$(dirname "$(dirname "$job_dir")")")" "$(basename "$job_dir")"
    [ "$first" -eq 1 ] || printf ','
    first=0
    printf '{"id":"%s","facts":"%s","meta":' "$job" "$(print_job_facts | tr '\n' ';')"
    cat "$meta"
    printf '}'
  done
  printf ']\n'
}

# The work dir as an absolute path (a `~/…` the caller configured is expanded by the shell before it gets here).
cmd_workdir() {
  mkdir -p "$1" && (cd "$1" && pwd -P)
}

cmd_pueue() {
  shift
  pq "$@"
}

# ─────────────────────────── dispatch ───────────────────────────

main() {
  local subcommand=${1:-}
  [ $# -gt 0 ] && shift
  case $subcommand in
    probe) cmd_probe "$@" ;;
    prepare) cmd_prepare "$@" ;;
    apply-groups) cmd_apply_groups "$@" ;;
    lease) cmd_lease "$@" ;;
    submit) cmd_submit "$@" ;;
    job) cmd_job "$@" ;;
    follow) cmd_follow "$@" ;;
    wait) cmd_wait "$@" ;;
    result) cmd_result "$@" ;;
    meta) cmd_meta "$@" ;;
    tail) cmd_tail "$@" ;;
    kill) cmd_kill "$@" ;;
    exec) cmd_exec "$@" ;;
    pueue) cmd_pueue "$@" ;;
    workdir) cmd_workdir "$@" ;;
    jobs) cmd_jobs "$@" ;;
    prune) cmd_prune "$@" ;;
    measure-copies) cmd_measure_copies "$@" ;;
    settle-queue) cmd_settle_queue "$@" ;;
    sweep-tmpdirs) cmd_sweep_tmpdirs "$@" ;;
    clean) cmd_clean "$@" ;;
    simctl-cleanup) cmd_simctl_cleanup "$@" ;;
    fetched) cmd_fetched "$@" ;;
    ios-device) cmd_ios_device "$@" ;;
    ios-device-shutdown) cmd_ios_device_shutdown "$@" ;;
    sync-tree) cmd_sync_tree "$@" ;;
    *) die "unknown subcommand: $subcommand" ;;
  esac
}

# Run as a script it dispatches; sourced (the unit tests call the functions one by one) it only defines them.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
