---
title: Your Own Machines
description: Run your chats on a Linux computer or a Mac you already have. How to add it, what agents can do there, and how to update, rename, move or remove it.
---

A Linux computer or a Mac you already have, at home, at the office or rented, can run your SAM chats.
You add it with one command. It needs no cloud account, and no opened ports: the machine connects to
SAM, not the other way round.

On a Mac, agents can build apps for iPhone and iPad and test them in the simulator. They can also build
Mac apps, but not open their windows. Signing an app for a real iPhone or for the App Store has not been
tried yet.

**Required OS**, Docker on a Mac, faster Xcode builds, the ports and ids SAM keeps for itself, and the macOS and Xcode
update notes on this page need a release after `v2026.12.28`.

## What you need

- One of these:
  - **A Linux computer** with an Intel, AMD or ARM processor (64-bit) that uses `systemd`, as Ubuntu,
    Debian and Fedora do, with [Docker](https://docs.docker.com/engine/install/) installed and running,
    and `curl`.
  - **A Mac with Apple silicon** (M1 or later). It needs no Docker. See
    [Prepare a Mac](#prepare-a-mac) first.
- A user who may use `sudo`. You need it only to add the machine and to take SAM off it.
- At least 8 GB of memory and 2 processor cores, and 20 GB of free disk. A chat asks for 2 cores, 4 GB
  of memory and 15 GB of disk unless you
  [choose something else](/docs/guides/compute-pools/#resource-requirements-how-much-machine-work-asks-for),
  and SAM keeps 1 GB of memory free for the machine itself. More room means more chats at once.

Whoever runs your SAM installation can run anything on a machine that joins it. Read
[what such a machine can and cannot reach](/docs/architecture/security/#machines-people-add-themselves)
before you add one that holds something private.

When Docker uses SELinux, SAM labels only its own folders that it shares with chats. It keeps
SELinux on and leaves the labels of your home and other files alone.
Starting chats with Docker SELinux additionally requires SAM's executable to have real
parent directories protected from replacement by other users. New installations validate
their destination on every machine.
The installer secures SAM's own files and folders, but leaves existing parents such as
`/opt` alone. If a chat reports that an executable path is writable by other users, its
error names the file or folder to fix. Have the machine administrator remove group and
world write access from that path.
If the reported path is a symbolic link, have the administrator install SAM through real
directories instead. SAM does not change existing parent permissions or links.
With Docker SELinux off, chats keep their existing read-only native executable mount.
With Docker SELinux on, chats and agent installation use a separate executable copy, so container labels cannot stop
SAM's native background service or its update unit from starting. SAM repairs its own executable
using your installed SELinux policy during installation, startup, upgrades and rollback.
Startup and rollback log a failed repair and keep their original behavior. A poisoned fallback
whose label cannot be repaired may still need administrator recovery.
Native agent updates also require a safe executable path and working installed SELinux policy
tools whenever the host uses SELinux, even if Docker does not. A refused version is tried again
after six hours; the administrator must fix the reported path or policy lookup before updates
can resume. Existing chats with Docker SELinux off keep working.
If an older SAM release already left its service unable to execute, follow
[Recover a service that cannot start](#recover-a-service-that-cannot-start). A service that
cannot start cannot repair itself.
Keep Docker's built-in seccomp profile. SAM refuses to start a chat with SELinux if that profile
is missing or replaced. Each chat and its Docker helper keep their own private SELinux categories. A chat
with [a Docker of its own](#a-docker-of-its-own-for-each-linux-chat) has no helper, and SELinux does not confine
that Docker. SAM does not install a broader policy or disable label checks.

### Recover a service that cannot start

Use this on an already registered Linux machine when `sam-machine.service` fails with
`203/EXEC` because SELinux denies execution of SAM's binary. Keep SELinux enforcing.
First update your SAM installation to a release containing this fix. The normal
installer downloads that installation's current agent for your processor, checks
that it understands the machine's lock, and restores SAM's executable label using
the machine's installed policy.

Keep the saved registration in `/opt/sam/state` intact. If it is missing or cannot
be read, stop and ask the machine administrator to diagnose it. Do not delete the
state or add a second machine in SAM. With the saved registration, **no real join
code is needed**: `recovery` below is only a nonsecret placeholder and is not sent
to enroll the machine again.

Run these commands on the machine, replacing `https://api.example.com` with your
installation's HTTPS API address:

```bash
sudo systemctl stop sam-machine.service
{ echo SAM_JOIN_CODE=recovery; curl -fsSL https://api.example.com/api/machines/install.sh; } | sudo sh
```

Stopping the failed service first cancels its automatic restarts, so the installer
can repair the existing installation. If the download or installation reports an
error, fix that cause before trying again.

Then open the existing machine in SAM. It should come online under the same name,
without a second machine appearing. Send a new message in the chat you had open on
it and check that it replies. If installation reports an unsafe parent path or
missing policy tool, have the machine administrator fix that cause and repeat the
recovery; SAM leaves existing parent directories alone.

### Prepare a Mac

- **Install Apple's developer tools.** To build apps, install Xcode, open it once, and let it download
  the simulators you want. For other work `xcode-select --install` is enough.
- **Install tools your projects need**, such as XcodeGen or CocoaPods, with
  [Homebrew](https://brew.sh). Agents can use what is there, and cannot add to it.
- **Close the home folders of the people who use it.** On a new Mac they are closed to other users. That of
  an older account can be open, and then chats can look into it too. The command that adds the Mac names
  such a folder and says how to close it.
- **Do not give Full Disk Access to programs that chats run**, such as `node`, `git`, Xcode's tools or
  SAM's own `/opt/sam/bin/vm-agent`, in System Settings under **Privacy & Security**. Chats run them too,
  and would then reach what macOS otherwise keeps from them. SAM does not need it. A terminal app you use
  yourself is fine.
- **Leave it on mains power.** SAM keeps such a Mac awake, but not one that runs on its battery or whose
  lid is closed.
- **Turn on starting up after a power failure** in System Settings, under Energy. If FileVault is on, a
  Mac that restarted waits for someone to sign in before it comes back online.

## Add a machine

1. Open **Infrastructure** in the main menu and choose **Add a machine**.
2. Give it a name, and choose which chats may use it: all your chats, or only your chats in one
   project. You can choose a project when you are its owner or an admin.
   ![The Add a machine of your own form: Name filled in with Mac mini, Use it for set to All your chats, a note that chats in a project with its own compute pool use that pool instead, and the buttons Cancel and Get the command.](/images/docs/own-machine-add.png)

3. Choose **Get the command**, copy it, and run it in a terminal on the machine. If your terminal uses the
   fish shell, start `bash` first.

   ![The next step, titled Add Mac mini: "Run this in a terminal on the machine. If you are on another device, send it there.", the command with a copy button, a note that it works once and until when, and "Waiting for your machine…".](/images/docs/own-machine-command.png)

The command has to run on the machine itself. If you opened SAM on another device, such as your phone,
send the command to the machine.

The page changes by itself when the machine has joined, and again when it is online. The first time
can take a few minutes, because the machine downloads what the chats need.

The command works once and for a short time, 15 minutes by default. Keep it to yourself: whoever runs
it adds their machine to your account. If the installation stops halfway, for example because Docker
is missing, fix the cause and run the same command again. If the 15 minutes have passed, get a new one.

You can have five machines at a time. An admin can
[change that, or turn adding machines off](/docs/guides/admin-settings/#peoples-own-machines).

### If you have used cloud machines until now

A machine for **all your chats** goes into your own [compute pool](/docs/guides/compute-pools/). If you
had no pool of your own, your new chats now run only on your machines, and no longer on the
installation's cloud machines. The same happens to your chats in a project when you add a machine to
that project and it had no pool of its own. The form says so before you add the machine. To use both,
add a cloud account to the same pool and choose at least one of its machines there.

### Which chats a Mac should get

For a single build, open **Chat options** above the new chat box and set **Required OS** to
**macOS**. Writing “use a Mac” in the message alone does not affect where SAM starts the chat.

![The Chat options panel with Required OS set to macOS and "Requires an available Mac in your compute pool." under it. vCPU, memory and disk are on Auto.](/images/docs/chat-options-required-os.png)

If **macOS** is greyed out, this chat would run in an **Instant container**, which is always Linux. Pick
another profile, or edit this one and set **Runtime**, under **Infrastructure**, to **Cloud VM or registered
machine**. If macOS stays greyed out, the skill you picked asks for an Instant container itself: pick another
skill, or none.

For every build that uses a particular skill, set **Required OS** on that skill instead. You can
also [set it on a profile, trigger or project](/docs/guides/compute-pools/#where-you-can-set-them).
The profile you use with it must not run in an Instant container, or the chat does not start.

Keep the Mac in the pool the project uses. If no Mac of yours in that pool can take the work,
SAM reports the problem. It cannot rent a Mac or use a teammate's Mac.

## What runs on it

Only your own chats, also when the machine is in a project's pool and others work in that project.
Your chats and tasks start there by themselves when the machine has room.

They have no administrator rights there: `sudo` does not work, because this is your computer and not one
that is thrown away afterwards. Your repository's devcontainer is not used.

### On Linux

Each chat gets its own container with SAM's default image. Agents can:

- work with files and run commands, as on a cloud machine;
- open ports. SAM does not find these by itself: ask the agent for the address;
- run containers of their own, with `docker` and `docker compose`.

Tools that need installing with `apt` can run in a container instead.

Containers that need `--privileged` do not start inside a Linux chat, unless you give
[each chat a Docker of its own](#a-docker-of-its-own-for-each-linux-chat). This affects tools that require
that mode, such as some local Kubernetes setups. Ordinary containers, image builds and
`docker compose` can run.

### A Docker of its own for each Linux chat

This is off until you switch it on, and needs a release after `v2026.12.30`. With it, every new chat on the
machine gets a block of 65,536 user ids that nothing else on the machine has, and a Docker that runs as the
first of them. A program that gets out of a container is then still an ordinary user without administrator
rights on your computer, also when it was root in a `--privileged` container. Agents can use:

- `--privileged` containers and Docker in Docker;
- memory and processor limits for containers;
- the repository's dev container, which an agent can start itself with the
  [Dev Container CLI](https://github.com/devcontainers/cli):
  `devcontainer up --update-remote-user-uid-default never --workspace-folder .` Without that option the CLI
  tries to give the container's user a number that does not exist in it, and stops. The chat itself goes on
  running in SAM's image.

Switch it on with this command on the machine:

```bash
sudo /opt/sam/bin/vm-agent machine chat-docker on
```

SAM first checks what the machine has, then starts such a Docker once and removes it again. If something is
missing or the trial fails, the command says what, removes the trial and leaves this off. The machine needs `systemd` 255 or
later, only version 2 of control groups, and accounts in its own files: SAM refuses a machine that gets accounts from
elsewhere, such as from a directory service (LDAP) or an image-based system (Fedora Silverblue or CoreOS). Ubuntu 24.04 and 26.04 and Fedora 44 have what is needed, and are what SAM was tested with.
If something that SAM itself added for this goes missing later, run the command again: it adds that again. What the
computer lacks, such as version 2 of control groups, you have to set up yourself first.
A chat that is just starting when you switch this on or off may fail to start.

- **Chats that are there already stay as they are**, also when they sleep and wake, for as long as their files are on
  the machine. A chat that goes on from its backup gets what is switched on at that moment. The same holds for chats
  with a Docker of their own after you switch this off. `sudo /opt/sam/bin/vm-agent machine chat-docker status` says
  how many there are of each.
- **What SAM adds to your computer:** an account `sam-chats` without a login, which reserves the ids in `/etc/subuid`
  and `/etc/subgid`, and while a chat runs, an account `sam-chat-…` and a service `sam-chat-….service`.
  Each account has a group with the same name. Deleting a chat ends everything that runs as its ids and deletes its files
  and images. `sam-chats` goes when you switch this off and no chat with a Docker of its own is left, or when you remove SAM.
  If such chats are left when you switch it off, run `off` again once the last one is deleted.
- **Your own Docker** still starts the container that the agent is in, as before. Your containers, images and volumes
  are not touched, and what the chat starts is not in your `docker ps`.
- **What a chat can still see and reach:** hardware and kernel information in `/sys` and parts of `/proc`, the names of your computer's
  services and containers and of the other chats' (not what they do or contain), the internet, your network,
  and services on your computer that listen on all addresses. It cannot reach a service that listens only on
  `127.0.0.1`, your files, your other programs, other chats, or the metadata service of a cloud.
- **It is not a virtual machine.** All chats use your computer's kernel, and a flaw in it could let one out. With SELinux, the
  chat's Docker runs in the type `spc_t`, which SELinux does not confine, because it has to create users and mounts of its own.
  The user ids and the closed-off view of the machine hold it there. The agent's own container stays confined by SELinux.
- **Going back to a SAM release from before this feature:** as long as the ids are reserved, the machine refuses such a release,
  also when an update fails, because it would run these chats with less protection than they were given. It keeps the newer one and gets no new chats
  until your SAM has caught up, or until you delete these chats and switch this off. Do not install an older release over it by hand.
- **If the computer joins a directory service later,** chats with a Docker of their own do not start or wake any more. SAM checks
  this at each start of a chat, so one that is awake goes on until it stops.

Switch it off for new chats with:

```bash
sudo /opt/sam/bin/vm-agent machine chat-docker off
```

### On a Mac

Each chat gets a hidden user account of its own, because apps for Apple's devices cannot be built in a
container. Agents can:

- work with files and run commands, but cannot open those of another chat, or yours in a
  [closed home folder](#prepare-a-mac);
- use Xcode, Swift, the simulators and what you installed with Homebrew;
- open ports. All chats share the Mac's ports, so when two of them want port 3000, the second has to take
  another one.

Because of the shared ports, a chat on a Mac can also reach the servers of other chats, and whatever you run at
`localhost` yourself. Give a database there a password. On Linux each chat has ports of its own.

Chats get the full speed of the Mac's processor and disk, so while a chat builds an app, your own programs can
become slower. With older versions of SAM, a chat's build fell far behind when anything else was busy on the Mac,
such as a simulator. If you added your Mac with a version before `v2026.12.28`, restart it once. Do that after
your installation has updated to `v2026.12.28` or later and the Mac has been online for ten minutes since, so
that it could update itself.

A simulator that starts for the first time keeps the processor busy for a minute or more, and a build at that
time takes about twice as long. SAM tells the agents on a Mac to build first and start the simulator after that.

Claude Code, Codex and OpenCode work on a Mac. Gemini CLI, Antigravity, Mistral Vibe and Amp install and start
there, in the same versions as elsewhere, but we have not tried a whole chat with them yet. With
OpenCode, a message you send while the agent works waits until it has finished.

Agents can use Docker only after you [switch it on](#docker-on-a-mac). Nobody can see a simulator's window. Agents
take screenshots of it instead.
A chat has no desktop, so an app for the Mac itself can be built and its code tested, but not looked at.
Files that a chat makes on a Mac can only be read by that chat. If an agent packs a Mac app for other
people, ask it to run `umask 022` before it builds, so that they can read the app's files.

SAM signs its own program on the Mac with Apple's hardened runtime, so a debugger cannot attach to the
program that runs a chat, not even from the chat itself, and that program writes no core file. A chat that
is running when the Mac updates keeps the program it started with, unprotected, until that program next
starts, for example when the Mac restarts; stopping and resuming the chat does not restart it. If SAM cannot
sign its program this way, chats on the Mac do not start and say why. If an update is undone to a release
from before this protection, the Mac runs without it until it updates again. This relies on System Integrity
Protection, which macOS has on unless you turned it off.

### How many processes a chat may run on a Mac

By default a chat on a Mac may run at most 1024 processes at once: its agent, its builds and everything they
start. One chat that starts processes without end then cannot fill the Mac's table of processes, which would
stop your own programs and the other chats from starting any. A chat at its limit can look stuck: commands in
that chat fail with "resource temporarily unavailable", while other chats and the Mac go on. macOS refuses a
new process at the limit at once rather than making it wait, so the message comes straight away, also when SAM
itself cannot start a program for the chat; a program that keeps trying again by itself can still look stuck
until the chat's processes end. The machine log
(`/opt/sam/state/machine.log`) has a line "chat process limit" with the limit each chat got when it started.

To allow a different number, write it to a file on the Mac:

```bash
echo 2048 | sudo tee /opt/sam/state/chat-process-limit
```

A chat gets the new limit the next time SAM starts the chat's program on the Mac, for example when it wakes
after a sleep or the Mac restarts. A number above what one account may have on the Mac
(`sysctl kern.maxprocperuid`, 2666 unless changed) is lowered to it, and anything but a whole number above zero
gives 1024. Delete the file to go back to 1024.

The limit guards against a chat that runs away; it is not a hard boundary. It is for each chat, not for all of
them together: a few chats at their limits can still fill the table (`sysctl kern.maxproc`, 4000 unless
changed). Processes that macOS starts for the chat, such as a simulator's, count towards it but are not held to
it. A chat that was running when the Mac updated to a version with the limit has none until SAM next starts its
program. On Linux a chat's container and its Docker each keep a limit of 8192
processes and threads.

### Ports and ids that SAM keeps for itself on a Mac

You only need this if a program of yours cannot get a port, or if you manage the Mac's accounts yourself.

- **Ports 48000 to 48007**, and 8 ports between 40000 and 47999 for each workspace, for its chats' SAM tools.
  The other ports in that range stay yours. SAM avoids ports that your programs already listen on as long as
  others are free.
- **User ids 6202 and 6203, and group id 6204.** Do not give them to an account or a group on the Mac.

### Faster Xcode builds

Xcode 27 or newer can reuse what it compiled before, also in another folder. SAM switches that on for every
chat on a Mac. When a chat goes to sleep, SAM keeps what it compiled, and your next chats on the same project
start with a copy. So the first build of a new chat compiles only what changed.

- Every project has its own, with at most 10 GB. SAM starts a new one every week, and deletes all of them when the
  disk gets nearly full. A copy takes hardly any extra room on the Mac's file system.
- What a chat compiled goes into the apps that later chats on the project build, and nobody sees it in a commit.
  After a chat worked on code that you do not trust, delete it and the project's other chats on the Mac, and then run
  `sudo rm -rf /opt/sam/caches` there. Deleting only the chat is not enough once it has slept.
- Tests, and builds that measure code coverage, are compiled anew in every chat, because they can depend on the
  folder they are in. Xcode measures coverage in every build of a Swift package, and of an app whose test plan asks
  for it. `xcodebuild … CLANG_COVERAGE_MAPPING=NO` switches that off for one build, and agents on a Mac are told so.
- SAM does this with a settings file that `XCODE_XCCONFIG_FILE` names. If a project has trouble with it, set
  that variable to nothing for the build, or in the project's settings in SAM. A file of your own there
  replaces SAM's.

### Docker on a Mac

Docker is off on a Mac until you turn it on. Open the Mac's page under **Infrastructure**. Under **Your tools**
it says whether Docker is on. Choose **Turn on Docker**, read what changes, and confirm with your
[second factor](/docs/guides/two-factor-authentication/), as for an [update](#docker-updates-from-sam). The Mac
starts with it within about two minutes. Agents cannot turn it on.

**You do not see the button?** It is only there if your account has a second factor, and by default from 24 hours
after you set that up or changed it. An administrator can also turn it off. The command below works without waiting.

![The dialog that opens: "Turn on Docker on Mac mini?" It says that your chats on this Mac are then less separate from each other, how much memory and disk Docker uses, and that you confirm with your passkey or authenticator app. The buttons are Cancel and Turn on.](/images/docs/own-machine-docker-mac.png)

You can also do it on the Mac itself, which needs its administrator password and not SAM:

```bash
sudo /opt/sam/bin/vm-agent machine docker on
```

SAM then installs a small Linux of its own for containers ([Colima](https://github.com/abiosoft/colima)), which runs
in the background as a hidden user without administrator rights. You do not need Docker Desktop, and SAM does not
touch one that you have. The first start takes a few minutes. New chats can use `docker` and `docker compose` from
then on, and open chats after they sleep and wake up.

- **It takes memory for as long as it is on**. It gets a quarter of the Mac's memory (at least 2 and at most 8 GB) and
  half of its processors, and at most 60 GB of disk. To choose, run the command and add for example `--memory 6 --cpus 4 --disk 100`.
  Running the command again changes the ones you name and restarts Docker. The disk can only grow.
- **With Docker on, your chats on this Mac are no longer kept apart from each other.** A chat can see and stop the
  containers of the others, and read and change their project folders. A container cannot open another chat's home
  folder, where the agent keeps what it signs in with. But a chat could put something into another one's project that
  this one then runs, and so get at that too. Keep Docker off if you run chats that you would not trust with each other's
  projects and accounts. The rest of the Mac stays closed to Docker.
- **A port that a container publishes is open to your network**, as with Docker on other computers. `127.0.0.1:8080:80`
  in place of `8080:80` keeps it to the Mac.
- **When a chat sleeps or ends**, SAM deletes the containers that use its folder or that it started with Compose, and the volumes of
  the latter. SAM gives each chat a Compose project name for that. What a chat starts under another name (`-p`), or
  without Compose and without its folder, stays until someone deletes it. Images stay for the next chat.

**Turn off Docker** on the Mac's page takes Docker off the Mac, with all containers, images and volumes in it. The
project files of your chats stay. On the Mac itself, this does the same:

```bash
sudo /opt/sam/bin/vm-agent machine docker off
```

## When a chat sleeps

When you leave a chat alone for a while, by default 15 minutes, it goes to sleep, as on a cloud
machine. On your own machine its files stay where they are. Write in the chat again and it goes on with
all of them, also with what a backup leaves out, such as installed packages and build output. Not kept are
containers the agent started and the data inside them. On Linux, their images are not kept either, while the
Docker of a Mac keeps them for its chats. On Linux, files outside the repository and the
home folder, such as in `/tmp`, are not kept either.

A Mac keeps the chat's user account as well, with its simulators, and the files the chat left in shared
folders such as `/tmp`: SAM removes those only when the chat is deleted. Going to sleep ends every
process of the account. If macOS or anything else starts one there later, the machine service ends it,
usually within 15 seconds, and writes what it was to its log (`/opt/sam/state/machine.log`). While
SAM is measuring or clearing up that chat's files, this waits until it is done: a few seconds for most
chats, about a minute for one with a million files.

A chat on a Mac cannot schedule a job of its own: macOS refuses its account `cron`, `at` and launchd
jobs, so nothing it scheduled runs while it sleeps. SAM cannot remove such a job either, and does not need
the extra access that would allow it. Only an administrator of the Mac, such as over ssh, can make one for
a chat's account. If a `cron` or `at` job is there when the chat goes to sleep, the chat stays on "stopping", its files
stay, and you cannot write in it. The machine service tries again after 1, 2, 4, 8 and 16 minutes, then
every 30 minutes. The chat finishes going to sleep at the first try that finds the job gone, or after
about an hour, when the account's number is retired: the chat keeps that number and its files. The
commands to remove the job are below, under the accounts SAM reuses.

SAM also keeps a small backup of a sleeping chat. On a Mac the backup has nothing from the account's
`Library` folder, where Xcode keeps simulators, build output and signing keys. If the machine is off or
full when you write, the chat goes on from that backup on another machine of its pool. If the pool has no
other, it stays asleep and says why. SAM does not try that message again by itself: when the machine is
back, send another one.

On another machine an agent sometimes cannot take up its own session again, for example OpenCode after a
move from a Mac to Linux. The chat then says so, and the agent reads the conversation before it goes on.

The files of a sleeping chat are deleted:

- when you archive or delete the chat;
- after seven days asleep by default (`machines.keepFilesDays`), or sooner if the backup expires first
  (`sessionSnapshots.keepDays`), so commit and push what you want to keep. An admin
  can [change both](/docs/guides/admin-settings/#peoples-own-machines);
- when the disk gets nearly full, by default 80%. SAM then deletes download caches of sleeping chats first, on
  a Mac also simulators and what Xcode built, and after that the files of the chats that slept longest, until
  there is room again. Those chats go on from their backup. On a Mac, SAM goes on past one such deletion
  that waits for something of that chat's own, but gives up no other chat while two have not ended, or
  while one waits for SAM's walk through the folders all chats share, by default for up to two hours:
  theirs would wait for the same walk;
- when a chat went on from its backup on another machine and falls asleep there. What the backup left out
  is then gone.

**Stop** on a chat's workspace (on the machine's page or the workspace's page) puts the chat to sleep
on your machine: SAM saves it, ends its processes, keeps its files as above and frees its place on the
machine. The workspace's page then opens the chat, shown as sleeping, and the machine's page shows the
workspace as sleeping until SAM has removed it from the machine. Send a message to go on with it. The stop button in the chat itself only
interrupts the agent.

If SAM cannot save the chat, Stop says why and leaves it running. A chat whose agent never started has
nothing to save: choose **Delete** on its workspace to end it. If the save only failed for now, SAM
tries again, so the chat may fall asleep a little later. Stop is also refused while the machine is
offline or not healthy, or when SAM cannot reach it during the save. If SAM saved the chat but could
not finish stopping it, Stop says so and SAM keeps trying until the chat sleeps. A workspace that SAM itself stops, for example when a task is cancelled,
still only stops its agent for now: choose **Delete** on it to end its processes and free its place.

If a workspace stops or fails before SAM could save all of it, its files stay until you delete it.
One exception: when a new task's agent cannot start at all, for example because it has no provider
connection, SAM deletes the workspace by itself. Its place on the machine is free again within a few
minutes. Nothing has run in it then: it holds SAM's copy of the repository, and anything you changed
from its terminal or uploaded to it while the agent was starting. A message you send just before the
workspace ends is not answered either. The chat says why the agent did not start.

SAM does this only when your machine says that no agent in the workspace ever took on a message. The
workspace stays until you delete it if an agent had already started working in it before failing to
start again, if the task's first message had files attached, if the chat was ever saved (a chat woken
from sleep), or if another agent was opened in it. It also stays when the machine says nothing about
earlier messages, as machines do that have not updated to SAM's newer machine program. If the
workspace is still there a few minutes after the chat says the agent did not start, choose **Delete**
on it to free its place.

SAM never deletes files of a chat you are using, or anything of your own. The machine's page shows how
many chats sleep there and how much disk they take.

## What its chats use

The machine's card on the **Nodes** page shows the memory and processor use of each chat, as on a rented
machine. Memory is at most about half a minute old. The processor numbers come every 15 minutes, so a chat that
just started has none yet, and the card says so. The chat's **Resources** panel keeps
[the history](/docs/guides/session-resources/). A Mac does not say what a chat reads from and writes to
the disk, or whether it ran out of memory. The disk figure is a "—" there, and no out-of-memory warning can
appear.

## When the machine is off or full

After an update of SAM, each machine updates itself within a few minutes. A chat that needs it in that
time waits for it, for up to 5 minutes unless your administrator changed that. A busy processor does not stop a new chat either: everything
on the machine only runs slower.

If your pool has only machines, a chat that cannot start for another reason says so at once instead of
waiting:

- **The machine did not answer**, or **no machine is online.** Turn it on, check its connection, and try
  again.
- **There is not enough free processor, memory or disk space.** Stop a chat that is open on the machine,
  or add another machine.
- **The disk is nearly full.** SAM starts no chats on a machine whose disk is nearly full. It deletes what
  sleeping chats can spare within a few minutes. On a Mac it first lists the folders open to every user
  (up to two hours, `SAM_ACCOUNT_SWEEP_LIST_TIMEOUT`) and then walks through them (up to three more hours,
  `SAM_ACCOUNT_SWEEP_PASS_TIMEOUT`). If the message stays, delete files of your own there, or add another
  machine.
- **The machine is still updating itself**, even after that wait. Try again a little later. If the message
  stays, restart the machine.

In a pool that also has cloud accounts, SAM rents a cloud machine instead.

After a restart the machine comes back online by itself. An agent that was working then stops; write to
it, and it goes on. If the power is cut, a file that was written in the last half minute may be empty. Commit and push work that you cannot lose.

## Update your tools

Under **Your tools**, the machine's page shows which version it has of the programs of yours that chats
depend on: Docker on Linux, macOS and Xcode on a Mac. For a Mac it also says whether Docker is on. **Old** means that its makers no longer fix problems
in that version. Docker that came with your system is never marked, because the system repairs it. It is only
a warning, and chats still run there.

![The Your tools section of a Mac. Docker is off, with a Turn on Docker button. macOS 26.7.4 has an update to 26.7.5 that needs a restart, and FileVault is off. Xcode 27.2 is installed and Apple publishes 27.3. Under each of those two is a How to update line to expand.](/images/docs/own-machine-tools-mac.png)

SAM can update **Docker on Ubuntu, Debian and Fedora**, and other systems that use `apt` or `dnf5`, if
you installed it from Docker's own packages or from the system's, including Fedora's Moby packages.
Choose **Update Docker** on the machine's page. Machines that use `dnf4`, and Docker installed by other
means, still need updating by hand. On a Mac, the page has a button that [turns Docker on or off](#docker-on-a-mac),
and SAM keeps that Docker up to date itself. Everything else you update on the machine itself, and the page says how.

### macOS and Xcode: check here, update on the Mac

The Mac reports the macOS versions Apple offers to it, including minor updates and major upgrades,
and whether Apple says each needs a restart. An unknown check stays unknown. The Xcode target is the
stable release in Apple's US App Store, with its minimum macOS requirement; availability for your
Mac and account may differ. Command Line Tools are not full Xcode. Full Xcode includes Apple's iOS SDK
and is needed for iOS apps.

Expand **How to update macOS** or **How to update Xcode** beside the tool for the steps and Apple links.
SAM has no download or install button for either. It never asks for, stores or uses your Mac or Apple
Account credentials. Authorize changes directly in Apple's interface on the Mac. Your company's
existing device management service may handle updates instead; ask its administrator.

Before macOS updates, back up, save work, connect to power and ensure enough free space. Open
**System Settings → General → Software Update** on the Mac. A restart interrupts all chats there.
With FileVault on, the Mac may stay offline until someone unlocks it locally; plan access before you
start. Major upgrades can affect projects and whether an old Xcode still runs.

For Xcode, use **App Store** on the Mac, or get a separate version from
[Apple Developer Downloads](https://developer.apple.com/xcode/resources/) to install alongside the old
one. An App Store update replaces its copy. Open the new Xcode to review its license and finish setup.
Choose its **Settings → Locations → Command Line Tools** entry only when you want to change the default
for all users. Check [Apple's compatibility table](https://developer.apple.com/support/xcode/) first.

Apple checks start after SAM accepts the Mac's registration and run in the background, normally
every six hours, apart from SAM's connection refresh. Removing the Mac from SAM stops these checks
when its service learns that registration was revoked. A temporary connection failure does not stop
already accepted checks. After a service restart, checks wait for SAM to accept the registration again.
They do not change automatic update preferences, FileVault or any installed software. Your existing
automatic updates remain Apple's responsibility and can still prompt you.

### Docker updates from SAM

What happens when you choose **Update Docker** for a Linux machine. When you turn Docker on or off on a Mac, only
steps 1 and 2 and the email in step 5 apply: open chats go on, and new ones can start meanwhile.

1. You confirm with your [second factor](/docs/guides/two-factor-authentication/), once for every update. If
   your account has none, set it up first. By default, SAM allows updates 24 hours after you set it up, and
   again 24 hours after you add or remove a method or generate new recovery codes. If your installation can
   send email, you get one about such a change, so you have that time to react if it was not you.
2. The machine picks the request up within about two minutes. If it has not after ten minutes, unless an
   administrator set another time, the request expires and nothing happens. Signing out of the session that asked, or changing a second factor, takes it
   back too.
3. The machine first checks what would change. If anything besides Docker's own packages would be installed,
   changed or removed, or if you hold one of Docker's packages at its version, it changes nothing and says so.
4. Docker restarts. Agents that are working on the machine stop. Their chats come back, and go on when you
   send a message. New ones wait until the update is done, for up to 30 minutes. Containers of your own come back only if they have a restart policy.
5. The page shows the old and the new version, or what went wrong. You also get an email that an update was
   requested, if your installation can send email.

Only you can do this. Agents cannot, and neither can an API token on its own: every update takes your second
factor. An administrator can [turn these updates off](/docs/guides/admin-settings/#peoples-own-machines) or
change how long the waits are.

On Fedora, any versionlock rule for an installed Docker package stops the update, including a version range
or an excluded release. SAM leaves the rule alone. It also stops if the lock listing is unfamiliar or uses
bracket patterns or escapes that SAM cannot check safely. After dnf finishes, SAM checks that every planned
Docker package version was actually installed; a transaction run in dnf's test mode does not count as an update.

**What this protects against, and what not.** The updates are built into SAM's program on the machine, and SAM
can only name one of them. Nobody can use the button to run something else. Someone who gets into your
account needs your second factor too, and one that they add themselves does not work for a day or longer. It does not protect the machine from the
people who run your SAM installation: they could change that program itself.

If an update fails on Linux, check the machine's package-manager logs. On Fedora, dnf5 keeps
them in `/var/log/dnf5.log`. SAM's update service journal also records lifecycle
details:

```bash
sudo journalctl -u sam-tool-update -u sam-machine
```

If turning Docker on or off fails on a Mac, look at the end of the log there:

```bash
sudo tail -n 60 /opt/sam/state/machine.log
```

### Lock updates with a passkey that the machine checks

You can add a lock on top. An update from SAM then also needs a passkey that is only for this machine, and the
machine checks it itself. Someone who takes over your SAM account, or who changes data in SAM, cannot start an
update without it. On a Mac, the lock covers turning Docker on and off from the page. The lock is off until you
add a passkey.

1. Run this on the machine. It shows a code and waits:

   ```bash
   sudo /opt/sam/bin/vm-agent machine lock
   ```

2. Open the machine's page, choose **Add a passkey** under **Your tools**, and enter the code there. The code
   stays in your browser and runs out after 15 minutes, unless an administrator set another time. The command
   does nothing while an administrator has these updates turned off.
3. Your browser or password manager makes the passkey. The machine says in its terminal that it has it.

From then on you use this passkey first and then confirm with your second factor as before. A machine takes up to
five passkeys, for example one on your phone and one on a security key. Add a second one, so that you have a spare.

If you lose one, take the lock off on the machine and add the others again. This needs its administrator
password, not SAM:

```bash
sudo /opt/sam/bin/vm-agent machine unlock
```

The lock also goes when you take SAM off the machine.

The lock does not protect the machine from the people who run your SAM installation: they provide the page that
makes the passkey, and SAM's program on the machine. Someone with administrator rights on the machine itself can
take the lock off too.

## Rename or move a machine

Open the machine under **Infrastructure** and choose **Rename or move**. Moving it to other chats changes where new
chats start. Chats that are open on it keep running. A stopped chat of a project that the machine no
longer serves cannot be started again there, and a sleeping one goes on from its backup.

## Remove a machine

Open the machine under **Infrastructure** and choose **Remove machine**. Chats that are open on it end
and cannot go on, so let their agents push first. Each says that its machine was removed, and you can still
read it. SAM starts no new ones there. Chats that sleep there can
only go on from their backup, without what a backup leaves out.

SAM cannot delete anything on a machine it no longer reaches. The files its chats left stay there.
To delete SAM and those files, run this on the machine:

```bash
sudo /opt/sam/bin/vm-agent machine uninstall
```

On a Mac, SAM reuses its hidden user accounts. After a chat ends, its account stays behind empty, and
uninstalling deletes it. macOS may refuse that to the Terminal app. The command then says so: allow
Terminal under **Privacy & Security**, **Full Disk Access** in System Settings, and run it again.

Before an account goes to another chat, SAM clears what was left there. If an administrator made a `cron` or `at`
job for the account, SAM cannot remove it: the account's number waits, and after an hour of tries
that all find the job, it is retired and goes to no chat again. Deleting the chat finishes once the job is
gone or the number is retired. `sudo /opt/sam/bin/vm-agent machine accounts` lists waiting and retired
numbers, with what holds them. To clear the job, run these as an administrator on the Mac, with the
account (`_samws<number>`) from that list and, for an `at` job, the job number `sudo atq` shows:

```bash
sudo crontab -u _samws<number> -r      # its cron jobs
sudo atrm <job number>                 # an at job
sudo rm /opt/sam/state/clearing/<number>   # a waiting number: try again now
sudo rm /opt/sam/state/retired/<number>    # a retired number: give it back
```

If macOS answers "Operation not permitted", the program you run them from needs Full Disk Access:
allow Terminal as above, or run them over ssh where remote logins have that
access, then run them again.

Give a retired number back only once nothing of its last chat is left.

You can also do these things [through the API](/docs/reference/api/#machines-you-add-yourself).
