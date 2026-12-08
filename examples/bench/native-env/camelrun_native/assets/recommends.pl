#!/usr/bin/perl
# Prints the Recommends that `apt-get install` (recommends on, Docker's default) would have added but the environment
# build (`--no-install-recommends`) did not: the unmet Recommends of the packages the build newly installed (the last
# `Install:` block of /var/log/apt/history.log for packages given as arguments), one per line. Runs unprivileged; reads only dpkg's and apt's logs.
use strict;
use warnings;

my (%installed, %provided, %recommends);
{
    local $/ = "";
    open(my $fh, '<', '/var/lib/dpkg/status') or die "dpkg status: $!";
    while (my $para = <$fh>) {
        $para =~ s/\n[ \t]+/ /g;
        my ($pkg) = $para =~ /^Package: (\S+)/m or next;
        my ($st) = $para =~ /^Status: (.*)$/m;
        next unless $st && $st =~ /installed$/ && $st !~ /not-installed|config-files/;
        $installed{$pkg} = 1;
        if (my ($pv) = $para =~ /^Provides: (.*)$/m) {
            $provided{(split /[\s(]/, $_)[0]} = 1 for map { s/^\s+//r } split /,/, $pv;
        }
        my ($rec) = $para =~ /^Recommends: (.*)$/m;
        $recommends{$pkg} = $rec if $rec;
    }
}
# Only the environment build's install, and only if it asked for one of the requested packages (the arguments): when
# the image already has them all, the build installs nothing, and the last entry is the image's own build, whose
# Recommends it left out on purpose.
my %want = map { $_ => 1 } @ARGV;
my (@new, $ours);
open(my $h, '<', '/var/log/apt/history.log') or die "apt history: $!";
while (my $l = <$h>) {
    # camelRun's environment build runs `apt-get ... install -y -q --no-install-recommends --no-remove <packages>`
    # (camelfsd environment_system.go); the image's own installs do not pass --no-remove.
    if ($l =~ /^Commandline: (.*)$/) {
        my $cmd = "$1 ";
        $ours = $cmd =~ / --no-remove / && grep { $want{(split /=/, $_)[0]} } split ' ', $cmd;
    }
    @new = map { (split /:/, $_)[0] } ($1 =~ /(?:^|\), )([^\s(]+) \(/g) if $ours && $l =~ /^Install: (.*)$/;
}
my %missing;
for my $p (@new) {
    next unless $recommends{$p};
    for my $group (split /,/, $recommends{$p}) {
        my @alts = map { (split /[\s(:]/, s/^\s+//r)[0] } split /\|/, $group;
        next if grep { $installed{$_} || $provided{$_} } @alts;
        $missing{join('|', @alts)} = 1;
    }
}
print "$_\n" for sort keys %missing;
