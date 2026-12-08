#!/usr/bin/perl
# Server log retention: the module's per-session audit log, pruned by age and
# held under a byte budget.
#
# The worldserver writes one JSONL file per session and UTC day under
# WrathBench.AuditDir, `<fingerprint>.<YYYY-MM-DD>.jsonl` (`<token>.…` before
# stack 0.2.0), rolling to the next day's at the first record after midnight UTC (wrath-mcp/module/PROTOCOL.md "Audit log").
# The chart's log-retention CronJob (templates/log-retention.yaml) runs this
# every hour from the worldserver image, which is where perl is, against the
# same `logs` subPath of the data PVC. `bun wb server log-retention` runs the
# same file, over stdin, inside the worldserver container as a dry run.
# A world per eval's worldserver writes its sessions' files into the same
# directory from a pod of its own (templates/_worldserver.tpl).
#
# Why perl and not `find -mtime -delete`: the one thing retention must never
# do is unlink a file the server will still write to — the server would keep
# writing into an inode nobody can see, the disk would not come back until the
# session ended, and the session's record would go with it. Three rules keep
# it off such a file, and each needs more than find:
#
#   delete   a day file dated before today (UTC) that is quiet for the window.
#            The writer only ever opens the current day's file and never a
#            past date, so a past day's file gets no further write by
#            construction, whatever the server's start time; a session that
#            went idle before midnight may still hold the descriptor, and the
#            unlinked inode goes with its next record, which rolls the file.
#   delete   an undated `<token>.jsonl` (the form before day files; left over
#            until it ages out) quiet for the window AND last written before
#            the current server process started. Such a file was held for its
#            session's life, and age alone did not prove it closed: a session
#            whose run died without logging out stands idle in the world with
#            its file open and nothing to write. The server writes a
#            `session_create` line the moment it opens a file, so a file the
#            running process holds has an mtime after its start; one older
#            than the start is held by nobody. The start comes from the
#            module's GET /health (`startedAtMs`), with the port secret. The
#            same rule covers today's day file, which can only be quiet for
#            the window under a window shorter than a day.
#   truncate what the second rule reaches but cannot delete, written since
#            the start: it is almost certainly closed, and if it is not, the
#            writer opened it O_APPEND, so emptying it in place loses nothing
#            that follows and frees the space now. The empty file is deleted
#            by the second rule after the next server restart.
#
# The second rule's proof is the shared worldserver's, and a world's pod is
# another process with another start: a file of a session on a world that has
# not ended is never deleted by it (emptied in place at most). Such files are
# known by their fingerprint, below.
#
# The budget. Age alone does not bound the directory: a raid of ten
# characters writes about 6 GB of audit in three hours, all of it today's,
# and a full volume kills the runs writing beside it. With
# WRATHBENCH_AUDIT_MAX_GB set, once the age pass is done and what is left is
# over the budget, files are deleted oldest first, by last write, until it is
# under, and only files a rule proves closed whatever their age:
#
#   a past day's file    as the first rule, without the quiet window.
#   an ended world's     a world per eval ends (infra/world.ts `endWorld`) only
#                        once its pod's API object is gone and its schema and
#                        realm are dropped, so it never boots again. The pod
#                        is deleted with no grace, so its object going does
#                        not prove its process stopped writing that instant:
#                        what protects a file is its last write being no later
#                        than the world's end (`endedAt`, set after the
#                        schema drop) and the re-check below. Its record
#                        (`<worlds>/<id>/world.json`,
#                        `"state": "ended"`) names its runs; each run's session
#                        record (`session/session.json`, or one per character
#                        under `sessions/` on a fan-out run) names its session
#                        by the token's fingerprint, the audit file's stem, and
#                        says which world it played on. The token is the run's
#                        own, random, used only against that world's module. So
#                        a file whose fingerprint is such a session's, whose
#                        session names that world, and whose last write is no
#                        later than the world's end, is taken as closed; one
#                        written after it had some other writer and is kept.
#   older than the start without worlds per eval only: the second rule's proof
#                        without the quiet window. With worlds on it is not
#                        used, because a fingerprint this pass cannot place
#                        could be a live world's.
#
# A file the server holds is never one of them. Each is stat'ed again just
# before its unlink, and one whose inode, size or last write changed since its
# proof was read is skipped (`changed`): something wrote to it. What is still
# over after that is open or unproven, and is said as such. An unreadable
# worlds dir places nothing: the pass goes on as where worlds are not visible.
#
# With the server unreachable only past days are deleted; the rest is
# truncated. Inside the worldserver container (the dry run) /proc/1 is the
# server itself, and a file any of its descriptors point at is never touched
# whatever the rules say; the dry run reports that count, so a non-zero
# `held` would be a session idle across midnight (harmless) or, for an
# undated file, the proof failing. One readdir, one stat per file, no content
# read; unlink and truncate are metadata operations.
#
# File names are token fingerprints, and before stack 0.2.0 were session
# tokens. Nothing here prints one or passes one to another program: counts
# and bytes only.
#
# A world per eval's console log is the one other thing pruned here: saved
# whole at the world's teardown as `<id>/server.log` under WRATHBENCH_WORLDS_DIR
# and never written again, so age is its whole rule, and one quiet for the
# window is deleted. The world's record beside it (`world.json`) is kept.
#
# Environment: WRATHBENCH_AUDIT_DIR, WRATHBENCH_LOG_RETENTION_DAYS (0 or empty
# disables), WRATHBENCH_AUDIT_MAX_GB (the budget, in GB of 1e9 bytes; 0 or
# empty: none), WRATHBENCH_WORLDS_DIR (unset: no worlds pass),
# WRATHBENCH_RUNS_DIR (the runs, read for their session ids; with the worlds
# dir, an ended world's files are placed), WRATHBENCH_WORLDS_ON (non-empty:
# the deployment has worlds per eval even where this pass cannot see them, as
# in the dry run), WRATHBENCH_MODULE_HOST (host:port), WRATHBENCH_MODULE_SECRET
# (or AC_WRATH_BENCH_SECRET, the worldserver's own), DRY_RUN (non-empty: report
# only), WRATHBENCH_RETENTION_HOLDER_PID (the process whose descriptors are
# checked; default 1 when that is a worldserver).
use strict;
use warnings;
use IO::Socket::INET;
use POSIX qw(strftime);

my $dir    = $ENV{WRATHBENCH_AUDIT_DIR} // '/azerothcore/env/dist/logs/wrathbench';
my $days   = $ENV{WRATHBENCH_LOG_RETENTION_DAYS} // '';
my $dry    = defined $ENV{DRY_RUN} && $ENV{DRY_RUN} ne '' && $ENV{DRY_RUN} ne '0';
my $host   = $ENV{WRATHBENCH_MODULE_HOST} // 'worldserver:8086';
my $secret = $ENV{WRATHBENCH_MODULE_SECRET} // $ENV{AC_WRATH_BENCH_SECRET} // '';
my $margin = 60;    # seconds; the server's clock and the file system's are the same node's, this is slack
my $on     = sub { my $v = $ENV{ $_[0] }; defined $v && $v ne '' && $v ne '0' };
my $worlds = $ENV{WRATHBENCH_WORLDS_DIR} // '';
my $runs   = $ENV{WRATHBENCH_RUNS_DIR} // '';
my $worlds_on = $worlds ne '' || $on->('WRATHBENCH_WORLDS_ON');
my $maxgb  = $ENV{WRATHBENCH_AUDIT_MAX_GB} // '';
my $budget = $maxgb =~ /^\d+(?:\.\d+)?$/ && $maxgb > 0 ? $maxgb * 1e9 : undef;

if ($days eq '' || $days !~ /^\d+(?:\.\d+)?$/ || $days == 0) {
    print "log retention: disabled (WRATHBENCH_LOG_RETENTION_DAYS is '$days'); nothing to do\n";
    exit 0;
}
my $window = $days * 86400;
my $now    = time;
my $cutoff = $now - $window;
my $today  = strftime('%Y-%m-%d', gmtime $now);    # the day file the writer opens now; any earlier date is closed to it

# --- the server's start, from the module -----------------------------------
my ($started, $sessions, $health_note);
if ($secret eq '') {
    $health_note = 'no module secret in the environment';
}
else {
    # Bounded: the whole exchange has ten seconds, and the body is read to its
    # Content-Length rather than to a close the server may never send.
    my $r = eval {
        local $SIG{ALRM} = sub { die "timeout\n" };
        alarm 10;
        my $s = IO::Socket::INET->new(PeerAddr => $host, Timeout => 5) or die "unreachable\n";
        print $s "GET /health HTTP/1.0\r\nAuthorization: Bearer $secret\r\nHost: $host\r\nConnection: close\r\n\r\n";
        my $buf = '';
        while ($buf !~ /\r\n\r\n/) { defined(sysread $s, $buf, 65536, length $buf) && length $buf < 1_000_000 or last; last if $buf =~ /\r\n\r\n/ || eof $s }
        my ($want) = $buf =~ /^Content-Length:\s*(\d+)/mi;
        my $head = index($buf, "\r\n\r\n") + 4;
        while (defined $want ? length($buf) - $head < $want : 1) {
            my $n = sysread $s, $buf, 65536, length $buf;
            last if !defined $n || $n == 0 || length $buf > 1_000_000;
        }
        close $s;
        alarm 0;
        $buf;
    };
    alarm 0;
    if (!defined $r) {
        my $why = $@ // 'failed';
        chomp $why;
        $health_note = "module at $host $why";
    }
    else {
        if ($r =~ m{^HTTP/\S+ 200 } && $r =~ /"startedAtMs"\s*:\s*(\d+)/) {
            $started  = int($1 / 1000);
            $sessions = $r =~ /"sessions"\s*:\s*(\d+)/ ? $1 : undef;
        }
        else {
            my ($status) = $r =~ m{^HTTP/\S+ (\d+)};
            $health_note = 'module answered ' . ($status // 'nothing') . ' to GET /health';
        }
    }
}

# --- descriptors the server holds, when this runs beside it ----------------
my $holder = $ENV{WRATHBENCH_RETENTION_HOLDER_PID};
if (!defined $holder || $holder eq '') {
    my $comm = '';
    if (open my $c, '<', '/proc/1/comm') { $comm = <$c> // ''; close $c; chomp $comm }
    $holder = $comm eq 'worldserver' ? 1 : undef;
}
my %held;    # "dev:ino" => 1
my $held_checked = 0;
if (defined $holder && opendir my $fdd, "/proc/$holder/fd") {
    for my $fd (readdir $fdd) {
        next if $fd eq '.' || $fd eq '..';
        my @st = stat "/proc/$holder/fd/$fd" or next;
        $held{"$st[0]:$st[1]"} = 1;
    }
    closedir $fdd;
    $held_checked = 1;
}

# --- the worlds' sessions, by fingerprint -----------------------------------
# Read only, and parsed by pattern: the image has perl's core and no JSON
# module, and both files are written as JSON.stringify(…, null, 2), whose
# top-level keys stand at two spaces. Anything that does not read cleanly
# places nothing.
my %ended_at;    # fingerprint => the end (unix s) of the ended world its session names
my %live_fp;     # fingerprint => 1: a session of a world that has not ended
my %wm = map { $_ => 0 } qw(ended live unread);
my $slurp = sub {
    my ($path) = @_;
    lstat $path or return undef;
    return undef unless -f _ && -s _ < 1_000_000;
    open my $fh, '<', $path or return undef;
    local $/;
    my $t = <$fh>;
    close $fh;
    $t;
};
my $worlds_seen = $worlds ne '' && $runs ne '';
my $wd;
if ($worlds_seen && !opendir $wd, $worlds) {
    # Fail closed, not stopped: nothing is placed in an ended world, and the
    # age pass and the past days' budget deletes still run.
    print STDERR "log retention: cannot read the worlds dir ($!): no ended world's files are placed this run\n";
    $worlds_seen = 0;
}
if ($worlds_seen) {
    for my $id (readdir $wd) {
        next unless $id =~ /\Aw[a-z2-7]{10}\z/;
        lstat "$worlds/$id" or next;
        next unless -d _;
        my $rec = $slurp->("$worlds/$id/world.json");
        my ($state) = defined $rec ? $rec =~ /^  "state": "(\w+)",?$/m : ();
        if (!defined $state) { $wm{unread}++; next }
        my $ended = $state eq 'ended';
        my ($end) = $ended ? $rec =~ /^  "endedAt": (\d+),?$/m : ();
        if ($ended && !defined $end) { $wm{unread}++; next }
        $end = int($end / 1000) if defined $end;
        # An end more than a day before the window's start: every file of it
        # is a past day's, quiet for the window, and the age pass's already.
        next if $ended && $end < $cutoff - 86400;
        $wm{ $ended ? 'ended' : 'live' }++;
        my ($ids) = $rec =~ /^  "runIds": \[(.*?)\]/ms;
        for my $run (defined $ids ? $ids =~ /"([A-Za-z0-9._-]+)"/g : ()) {
            next if $run eq '.' || $run eq '..' || $run eq 'archive';
            my @records = ("$runs/$run/session/session.json");
            if (opendir my $cd, "$runs/$run/sessions") {
                push @records, map { "$runs/$run/sessions/$_/session.json" } grep { /\A[A-Za-z]+\z/ } readdir $cd;
                closedir $cd;
            }
            for my $s (@records) {
                my $t = $slurp->($s) // next;
                my ($fp) = $t =~ /^  "id": "([0-9a-f]{16})",?$/m or next;
                my ($on_world) = $t =~ /^  "world": "([^"\\]*)",?$/m;
                if (!$ended) { $live_fp{$fp} = 1; next }
                # Closed only on the session's own word that it played here.
                next unless defined $on_world && $on_world eq $id;
                $ended_at{$fp} = $end if !defined $ended_at{$fp} || $end < $ended_at{$fp};
            }
        }
    }
    closedir $wd;
    delete @ended_at{ keys %live_fp };
}
my $fp_of = sub { my ($fp) = $_[0] =~ /\A([0-9a-f]{16})\.\d{4}-\d{2}-\d{2}\.jsonl\z/; $fp };

# --- the pass ---------------------------------------------------------------
opendir my $dh, $dir or do { print STDERR "log retention: cannot read the audit dir: $!\n"; exit 1 };
my %n = map { $_ => 0 } qw(deleted pastday truncated kept empty held failed);
my %b = map { $_ => 0 } qw(deleted pastday truncated kept held);
my @left;    # what the age pass leaves: [path, size after it, mtime, why it is closed or undef, inode]
for my $name (readdir $dh) {
    next if $name eq '.' || $name eq '..';
    my $path = "$dir/$name";
    my @st = lstat $path or next;
    next unless -f _;    # plain files only; never follow a link, never recurse
    my ($dev, $ino, $size, $mtime) = @st[0, 1, 7, 9];
    # The date is the name's last dotted part before .jsonl: a token may carry
    # dots of its own, so nothing earlier in the name is read.
    my ($date) = $name =~ /\.(\d{4}-\d{2}-\d{2})\.jsonl\z/;
    my $pastday = defined $date && $date lt $today;
    my $fp = $fp_of->($name);
    my $live = defined $fp && $live_fp{$fp};
    my $held_here = $held{"$dev:$ino"};
    my $closed =
        $held_here                                                                ? undef
      : $pastday                                                                  ? 'pastday'
      : defined $fp && defined $ended_at{$fp} && $mtime <= $ended_at{$fp}         ? 'world'
      : !$worlds_on && defined $started && $mtime < $started - $margin            ? 'start'
      :                                                                             undef;
    if ($mtime > $cutoff) { $n{kept}++; $b{kept} += $size; push @left, [$path, $size, $mtime, $closed, $ino]; next }
    if ($held_here) { $n{held}++; $b{held} += $size; push @left, [$path, $size, $mtime, undef]; next }
    if ($pastday || (!$live && defined $started && $mtime < $started - $margin)) {
        if ($dry || unlink $path) { $n{deleted}++; $b{deleted} += $size; if ($pastday) { $n{pastday}++; $b{pastday} += $size } } else { $n{failed}++; push @left, [$path, $size, $mtime, undef] }
        next;
    }
    if ($size == 0) { $n{empty}++; next }
    if ($dry || truncate $path, 0) { $n{truncated}++; $b{truncated} += $size } else { $n{failed}++; push @left, [$path, $size, $mtime, undef] }
}
closedir $dh;

# --- the budget -------------------------------------------------------------
my %u = map { $_ => 0 } qw(deleted pastday world start failed changed);
my %ub = map { $_ => 0 } qw(deleted pastday world start);
# The tests' one seam: a directory of two FIFOs, `ready` written and `go`
# read here, so a test can write to a file between its proof and the budget.
if (defined(my $gate = $ENV{WRATHBENCH_RETENTION_TEST_GATE})) {
    if (open my $r, '>', "$gate/ready") { print $r "ready\n"; close $r }
    if (open my $g, '<', "$gate/go") { my $line = <$g>; close $g }
}
my $total = 0;
$total += $_->[1] for @left;
my $before = $total;
if (defined $budget && $total > $budget) {
    for my $f (sort { $a->[2] <=> $b->[2] } grep { defined $_->[3] } @left) {
        last if $total <= $budget;
        my ($path, $size, $mtime, $why, $ino) = @$f;
        # The proof is as old as the stat it read: a file written, replaced or
        # gone since is not the file it proved closed.
        my @now = lstat $path;
        if (!@now || !-f _ || $now[1] != $ino || $now[7] != $size || $now[9] != $mtime) { $u{changed}++; next }
        if ($dry || unlink $path) { $u{deleted}++; $ub{deleted} += $size; $u{$why}++; $ub{$why} += $size; $total -= $size } else { $u{failed}++ }
    }
}

# --- the worlds' saved console logs ----------------------------------------
my %w  = map { $_ => 0 } qw(deleted kept failed unread);
my %wb = map { $_ => 0 } qw(deleted kept);
my $lw;
if ($worlds ne '' && !opendir $lw, $worlds) {
    # Said, and the job's exit says it, after the report the passes above earned.
    print STDERR "log retention: cannot read the worlds dir: $!\n";
    $w{unread} = 1;
}
elsif ($worlds ne '') {
    my $wd = $lw;
    for my $id (readdir $wd) {
        next if $id eq '.' || $id eq '..';
        lstat "$worlds/$id" or next;
        next unless -d _;    # a world's directory, never a link to one
        my $path = "$worlds/$id/server.log";
        my @st = lstat $path or next;
        next unless -f _;
        my ($size, $mtime) = @st[7, 9];
        if ($mtime > $cutoff) { $w{kept}++; $wb{kept} += $size; next }
        if ($dry || unlink $path) { $w{deleted}++; $wb{deleted} += $size } else { $w{failed}++ }
    }
    closedir $wd;
}

# --- the report: counts and bytes, never a name -----------------------------
my $gb = sub { sprintf '%.2f GB', $_[0] / 1e9 };
my $server = defined $started
    ? 'server started ' . strftime('%Y-%m-%dT%H:%M:%SZ', gmtime $started) . (defined $sessions ? ", $sessions live session(s)" : '')
    : "server start unknown ($health_note): only past days deleted this run, other quiet files truncated";
print "log retention: window ${days}d, $server\n";
printf "  deleted:   %5d files, %s  (quiet for the window: %d past day file(s), %s; the rest closed before the server started)\n", $n{deleted}, $gb->($b{deleted}), $n{pastday}, $gb->($b{pastday});
printf "  truncated: %5d files, %s  (quiet for the window, written since the server started: emptied in place, deleted after the next restart)\n", $n{truncated}, $gb->($b{truncated});
printf "  kept:      %5d files, %s  (written within the window)\n", $n{kept}, $gb->($b{kept});
printf "  empty:     %5d files              (already emptied, awaiting a server restart)\n", $n{empty};
printf "  held:      %5d files, %s  (open in the server process beside this run; never touched)\n", $n{held}, $gb->($b{held}) if $held_checked;
printf "  failed:    %5d files              (the operation was refused; see the job's exit status)\n", $n{failed} if $n{failed};
if (defined $budget) {
    my $by = $worlds_on
        ? sprintf('%d past day, %d of ended worlds', $u{pastday}, $u{world})
        : sprintf('%d past day, %d last written before the server started', $u{pastday}, $u{start});
    printf "  budget:    %5d files, %s  (%s in the directory after the age pass, budget %s; deleted oldest first among files proven closed: %s)\n", $u{deleted}, $gb->($ub{deleted}), $gb->($before), $gb->($budget), $by;
    printf "  over:      %s past the budget still  (the rest is open, or not proven closed%s)\n", $gb->($total - $budget), $worlds_on && !$worlds_seen ? ': worlds per eval are not visible here' : '' if $total > $budget;
    printf "  changed:   %5d files              (written, replaced or gone since their proof was read: skipped)\n", $u{changed} if $u{changed};
    printf "  failed:    %5d files              (a budget unlink was refused; see the job's exit status)\n", $u{failed} if $u{failed};
}
if ($worlds_seen) {
    printf "  sessions:  %d of an ended world placed, from %d ended world(s); %d of %d live world(s), never deleted by the server-start rule%s\n",
        scalar(keys %ended_at), $wm{ended}, scalar(keys %live_fp), $wm{live}, $wm{unread} ? "; $wm{unread} world record(s) unreadable" : '';
}
elsif ($worlds_on) {
    print "  sessions:  worlds per eval are on but not visible here: an ended world's files are not placed\n";
}
printf "  worlds:    %5d server logs deleted, %s; %d kept, %s  (a world's console log saved at its teardown, quiet for the window)\n", $w{deleted}, $gb->($wb{deleted}), $w{kept}, $gb->($wb{kept}) if $worlds ne '' && !$w{unread};
print "  worlds:    the worlds dir could not be read: no server log pruned (see the job's exit status)\n" if $w{unread};
printf "  failed:    %5d server logs        (the unlink was refused; see the job's exit status)\n", $w{failed} if $w{failed};
print "  dry run: nothing was changed\n" if $dry;
exit($n{failed} || $u{failed} || $w{failed} || $w{unread} ? 1 : 0);
