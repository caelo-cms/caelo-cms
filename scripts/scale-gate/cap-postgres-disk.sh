#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
#
# perf/stage-cloud-bounds — hold a container's disk to what a Cloud SQL SSD
# of <gb> GB gives (Persistent Disk SSD's rates per GB: 30 reads and 30
# writes a second, 0.48 MiB/s each way), with cgroup v2 `io.max` on the
# disk that holds Docker's data, then read the limit back and print it.
#
#   scripts/scale-gate/cap-postgres-disk.sh <container> <gb>
#
# Docker sets `--device-read-iops` and its kin only at `docker run` and has
# no update for them, so the limit is written into the container's cgroup
# (systemd's `docker-<id>.scope`, found through its main process). A
# restart creates the scope again: run this after every start. Needs sudo
# (a GitHub runner has it) and Linux with cgroup v2.

set -eu
name=$1
gb=$2
iops=$((30 * gb))
bps=$(awk -v g="$gb" 'BEGIN { printf "%d", 0.48 * g * 1048576 }')
# The device under Docker's data (major:minor), then its whole disk:
# io.max takes disks, not partitions.
dev=$(findmnt -n -o MAJ:MIN --target /var/lib/docker | tr -d ' ')
if [ -e "/sys/dev/block/$dev/partition" ]; then dev=$(cat "/sys/dev/block/$dev/../dev"); fi
pid=$(docker inspect -f '{{.State.Pid}}' "$name")
cg="/sys/fs/cgroup$(sed -n 's/^0:://p' "/proc/$pid/cgroup")"
# The io controller where systemd has not switched it on for the slice.
if [ ! -e "$cg/io.max" ]; then
  echo +io | sudo tee "$(dirname "$cg")/cgroup.subtree_control" >/dev/null
fi
echo "$dev rbps=$bps wbps=$bps riops=$iops wiops=$iops" | sudo tee "$cg/io.max" >/dev/null
want="$dev rbps=$bps wbps=$bps riops=$iops wiops=$iops"
got=$(docker exec "$name" cat /sys/fs/cgroup/io.max)
echo "$name io.max: $got (expected $want; a ${gb} GB Cloud SQL SSD)"
test "$got" = "$want"
