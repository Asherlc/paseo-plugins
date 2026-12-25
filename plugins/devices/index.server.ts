import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentToolsRpc,
  annotateRpc,
  assignRpc,
  createRpc,
  frameRpc,
  inputRpc,
  listPreviewsRpc,
  listRpc,
  openPreviewRpc,
  powerRpc,
  type Device,
} from "./shared/contracts";
import { canReceiveAnnotation, MAX_PIXELS } from "./shared/annotation";
import { CATALOG_GUIDANCE, type PreviewStatus } from "./shared/previews";
import * as android from "./server/android";
import { PICKER_SOCKET, claimPreviewTarget, injectDeviceTools, syncAgentConfigs } from "./server/agents";
import { saveAnnotation } from "./server/annotations";
import { encode, forget, type Frame } from "./server/frames";
import { stopImageHelper } from "./server/images";
import * as ios from "./server/ios";
import { openPreview as startPreview, previewsFor, previewStatusDevice } from "./server/previews";
import { servePicker, type Picker } from "./server/picker";
import { XcodeFirstLaunchError } from "./server/xcode";
import {
  addAssignment,
  agentToolsAllowed,
  allowAgentTools,
  assignments,
  forgetDeletedSimulators,
  holderOf,
  isOwned,
  loadState,
  owned,
  removeAssignment,
  setOwned,
  setTarget,
  targetOf,
  trackedDeviceIds,
} from "./server/state";

type Platform = { available: boolean; reason: string };
type Listed = Omit<Device, "owned" | "agentTools" | "error">;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const previewStatusText = (status: PreviewStatus) => {
  if (status.state === "idle") return "no preview launched yet";
  if (status.state === "building") return `building ${status.previewId}…`;
  if (status.state === "opened") return `opened ${status.previewId}`;
  return `error on ${status.previewId}: ${status.error}`;
};

// UI previews use the workspace directory from the assignment matching the workspace and device
const previewDirectory = (workspaceId: string, deviceId?: string) => {
  const assignment = deviceId
    ? assignments().find((a) => a.workspaceId === workspaceId && a.deviceId === deviceId)
    : targetOf(workspaceId);
  if (!assignment) throw new Error("Add a device to this workspace first");
  return assignment.directory;
};

// Boots run in the background (they outlast the client's 60 s RPC timeout); the list reports them.
const booting = new Map<string, Promise<void>>();
// why the last boot failed, until the device is on or a new boot starts
const failures = new Map<string, string>();

function track(deviceId: string, work: Promise<unknown>): void {
  failures.delete(deviceId);
  const done: Promise<void> = work
    // an emulator that came back under a new serial: point its workspace's agents at it
    .then(() => syncAgentConfigs().catch((error) => console.error("syncing agent-device configs:", error)))
    // a boot that was cancelled (the device turned off meanwhile) isn't a failure
    .catch(
      (error: unknown) => void (booting.get(deviceId) === done && failures.set(deviceId, message(error))),
    )
    .finally(() => {
      if (booting.get(deviceId) === done) booting.delete(deviceId);
      listing = null;
    });
  booting.set(deviceId, done);
}

let availability: { at: number; value: Promise<[Platform, Platform]> } | null = null;
function available() {
  if (!availability || Date.now() - availability.at > 60_000) {
    availability = {
      at: Date.now(),
      value: Promise.all([ios.iosAvailability(), android.androidAvailability()]),
    };
  }
  return availability.value;
}

/** One platform's devices; a failure (adb restarting, simctl busy) leaves the other platform's list alone. */
async function listPlatform(
  platform: Platform,
  load: () => Promise<Listed[]>,
): Promise<{ platform: Platform; devices: Listed[] }> {
  if (!platform.available) return { platform, devices: [] };
  try {
    return { platform, devices: await load() };
  } catch (error) {
    if (error instanceof XcodeFirstLaunchError) {
      availability = null;
      return { platform: { available: false, reason: error.message }, devices: [] };
    }
    return {
      platform: { available: false, reason: `Couldn't list devices: ${message(error)}` },
      devices: [],
    };
  }
}

async function loadListing() {
  const [iosOk, androidOk] = await available();
  // Snapshot before simctl starts so a concurrent creation isn't mistaken for a deletion.
  const tracked = trackedDeviceIds();
  const [iosList, androidList] = await Promise.all([
    listPlatform(iosOk, async () => {
      const { known, devices } = await ios.listIos();
      if (await forgetDeletedSimulators(tracked, known, booting)) await syncAgentConfigs();
      return devices;
    }),
    listPlatform(androidOk, android.listAndroid),
  ]);
  if (androidList.platform.available) {
    // An emulator copy that stopped outside the plugin (a crash, a reboot) can't come back: it ran
    // read-only. Forget it, or the next emulator on its port would be taken for the copy.
    const listed = new Set(androidList.devices.map((d) => d.id));
    const gone = owned().filter(
      (id) =>
        id.startsWith("android:") &&
        !listed.has(id) &&
        !booting.has(id) &&
        !failures.has(id) &&
        // adb can briefly list nothing (another tool restarting its server)
        !android.emulatorRunning(id.slice("android:".length)),
    );
    for (const id of gone) await setOwned(id, false);
    if (gone.length) await syncAgentConfigs();
  }
  return {
    ios: iosList.platform,
    android: androidList.platform,
    devices: [...iosList.devices, ...androidList.devices],
  };
}

// Every client's sidebar polls the list and each poll runs simctl, adb and the emulator: share
// one run for a couple of seconds. Anything that changes devices clears it.
let listing: { at: number; value: ReturnType<typeof loadListing> } | null = null;
function listDevices() {
  if (!listing || Date.now() - listing.at > 2_000) listing = { at: Date.now(), value: loadListing() };
  return listing.value;
}

function withStatus(listed: Listed[]): Device[] {
  const devices: Device[] = listed.map((d) => {
    if (d.state === "booted") failures.delete(d.id);
    return {
      ...d,
      state: booting.has(d.id) ? "booting" : d.state,
      owned: isOwned(d.id),
      agentTools: agentToolsAllowed(d.id),
      error: failures.get(d.id) ?? null,
    };
  });
  // A new emulator isn't in `adb devices` for its first seconds, and a copy that failed to start
  // never is: show both until they boot or are deleted.
  for (const id of new Set([...booting.keys(), ...failures.keys()])) {
    if (devices.some((d) => d.id === id) || (!booting.has(id) && !isOwned(id))) continue;
    const platform = id.startsWith("ios:") ? "ios" : "android";
    devices.push({
      id,
      platform,
      name: "New copy",
      detail: "",
      state: booting.has(id) ? "booting" : "shutdown",
      kind: platform === "ios" ? "simulator" : "emulator",
      owned: isOwned(id),
      agentTools: agentToolsAllowed(id),
      error: failures.get(id) ?? null,
    });
  }
  // A held device that left the host (unplugged, runtime unavailable, or a listing that failed for a
  // moment) stays its workspace's: shown, so it can be released, and back when it returns.
  for (const { deviceId: id } of assignments()) {
    if (devices.some((d) => d.id === id)) continue;
    devices.push({
      id,
      platform: id.startsWith("ios:") ? "ios" : "android",
      name: "Missing device",
      detail: "not on this host",
      state: "shutdown",
      // nothing to turn on, off, copy or delete: it can only be released
      kind: "physical",
      owned: false,
      agentTools: agentToolsAllowed(id),
      error: null,
    });
  }
  return devices;
}

async function serial(deviceId: string): Promise<string> {
  const s = await android.serialOf(deviceId);
  if (!s) throw new Error("The emulator is off");
  return s;
}

const frameOf = (deviceId: string): Promise<Frame | null> =>
  deviceId.startsWith("ios:") ? ios.iosFrame(deviceId.slice(4)) : serial(deviceId).then(android.androidFrame);

function boot(deviceId: string): void {
  if (deviceId.startsWith("ios:")) return track(deviceId, ios.bootIos(deviceId.slice(4)));
  if (!deviceId.startsWith("avd:")) throw new Error("Only simulators and emulators can be turned on here");
  // tracked before the first await, so a second request sees it booting
  track(
    deviceId,
    (async () => {
      if (await android.serialOf(deviceId)) return;
      await (
        await android.launchAvd(deviceId.slice(4), false)
      ).ready;
    })(),
  );
}

/** An emulator copy can't come back once off (it runs read-only from its AVD): it is forgotten. */
async function turnOff(deviceId: string): Promise<void> {
  forget(deviceId);
  // stops tracking a boot in progress, so its failure isn't reported
  booting.delete(deviceId);
  failures.delete(deviceId);
  if (deviceId.startsWith("ios:")) return ios.shutdownIos(deviceId.slice(4));
  await android.shutdownAndroid(await serial(deviceId));
  if (deviceId.startsWith("android:") && isOwned(deviceId)) await setOwned(deviceId, false);
}

/** Deletes a device this plugin created: the simulator with its data, or the emulator copy. */
async function deleteOwned(deviceId: string): Promise<void> {
  forget(deviceId);
  failures.delete(deviceId);
  if (deviceId.startsWith("ios:")) await ios.deleteIos(deviceId.slice(4));
  else await android.shutdownAndroid(await serial(deviceId)).catch(() => {}); // already gone is fine
  await setOwned(deviceId, false);
}

export default function contribute(server: PluginServerContext) {
  // files from before an update, or for an emulator that changed while the daemon was down
  const ready = loadState().then(() =>
    syncAgentConfigs().catch((error) => console.error("syncing agent-device configs:", error)),
  );
  const stopReaper = ios.startIdleReaper();
  const stopDeviceTools = injectDeviceTools(server, ready);

  // Agents switch between their workspace's devices, or take a free one the user allowed agents on
  const picker: Picker = {
    async list(workspace) {
      await ready;
      const allowed = withStatus((await listDevices()).devices).filter((d) => d.agentTools);
      if (!allowed.length)
        return "The user hasn't allowed agents on any device. They do that in this workspace's Device panel.";
      const target = targetOf(workspace.workspaceId)?.deviceId;
      return allowed
        .map((d) => {
          const holder = holderOf(d.id);
          const held = !holder
            ? "free"
            : holder.workspaceId !== workspace.workspaceId
              ? `in use by ${holder.workspaceName}`
              : d.id === target
                ? "this workspace's, the device tools drive it"
                : "this workspace's";
          return `${d.id}: ${d.name}${d.detail ? ` (${d.detail})` : ""}, ${d.state}, ${held}`;
        })
        .join("\n");
    },
    async use(workspace, deviceId, agentId) {
      await ready;
      const listed = (await listDevices()).devices;
      const device = withStatus(listed).find((d) => d.id === deviceId);
      if (!device) throw new Error("No such device on this host; call list_devices");
      // listed so the user can release or delete it, not to be driven: a held device that left the
      // host, or an emulator copy that failed to start (it ran read-only, so it can't start again)
      if (!booting.has(deviceId) && !listed.some((d) => d.id === deviceId))
        throw new Error(`${device.name} isn't on this host right now; use another device`);
      if (!device.agentTools)
        throw new Error(`The user hasn't allowed agents on ${device.name}; they do that in the Device panel`);
      // another workspace's device stays theirs
      await addAssignment(workspace, deviceId, false);
      await setTarget(workspace.workspaceId, deviceId, agentId);
      // a USB phone that's offline can't be turned on from here
      if (device.state === "shutdown" && device.kind !== "physical") boot(deviceId);
      await syncAgentConfigs();
      listing = null;
      return device.state === "booted"
        ? `The device tools drive ${device.name} now`
        : `The device tools drive ${device.name} now; they reach it once it's on`;
    },
    async listPreviews(workspace, deviceId) {
      await ready;
      const device = previewStatusDevice(workspace.workspaceId, deviceId);
      const { catalog, status } = await previewsFor(workspace.directory, workspace.workspaceId, device);
      const lines = [`Previews in ${workspace.workspaceName}:`];
      if (!catalog?.previews.length) lines.push(CATALOG_GUIDANCE);
      else for (const preview of catalog.previews) lines.push(`  ${preview.id} — ${preview.title}`);
      lines.push(`Status (${device ?? "no selected device"}): ${previewStatusText(status)}`);
      lines.push("After open_preview, call list_previews and wait for opened before driving the device.");
      return lines.join("\n");
    },
    async openPreview(workspace, previewId, deviceId, agentId) {
      await ready;
      const device = deviceId ?? targetOf(workspace.workspaceId)?.deviceId;
      if (!device) throw new Error("No device is selected; call use_device first");
      const { catalog, status } = await startPreview(
        workspace.directory, workspace.workspaceId, previewId, device, true,
      );
      // the start is valid: point the tools at this simulator and route annotations to the claiming chat
      await claimPreviewTarget(workspace.workspaceId, device, agentId);
      return `Building ${previewId} on ${device} (${status.state}). Call list_previews until opened, then open a device session for ${catalog.bundleId} with foreground enabled and without relaunching the app.`;
    },
  };
  const stopPicker = servePicker(PICKER_SOCKET, picker);

  server.handle(listRpc, async () => {
    await ready;
    const { devices, ...platforms } = await listDevices();
    return { ...platforms, devices: withStatus(devices), assignments: [...assignments()] };
  });

  server.handle(assignRpc, async ({ deviceId, takeOver, release, ...workspace }) => {
    await ready;
    if (release) {
      // a panel a poll behind mustn't release a device another workspace took meanwhile
      if (!(await removeAssignment(workspace.workspaceId, deviceId)))
        throw new Error("It isn't this workspace's device any more");
      await syncAgentConfigs();
      return { message: "Released the device" };
    }
    if (!booting.has(deviceId) && !(await listDevices()).devices.some((d) => d.id === deviceId)) {
      throw new Error("That device isn't on this host");
    }
    const result = await addAssignment(workspace, deviceId, takeOver);
    await syncAgentConfigs();
    return { message: result };
  });

  server.handle(agentToolsRpc, async ({ deviceId, allow }) => {
    await ready;
    if (allow && !(await listDevices()).devices.some((d) => d.id === deviceId)) {
      throw new Error("That device isn't on this host");
    }
    await allowAgentTools(deviceId, allow);
    // agents already running read their workspace's file on every call
    await syncAgentConfigs();
    return { message: allow ? "Agents in its workspace can drive it" : "Agents can't drive it any more" };
  });

  server.handle(listPreviewsRpc, async ({ workspaceId, deviceId }) => {
    await ready;
    const device = deviceId ?? targetOf(workspaceId)?.deviceId;
    const { catalog, status } = await previewsFor(previewDirectory(workspaceId, device), workspaceId, device);
    return { previews: catalog?.previews ?? [], status, guidance: catalog ? null : CATALOG_GUIDANCE };
  });

  server.handle(openPreviewRpc, async ({ workspaceId, deviceId, previewId }) => {
    await ready;
    const { status } = await startPreview(
      previewDirectory(workspaceId, deviceId),
      workspaceId,
      previewId,
      deviceId,
      false,
    );
    return { message: `Building ${previewId}`, status };
  });

  // An archived workspace gives its devices back. One made for it ("New copy") is turned off, not
  // deleted: archiving can be undone, and a simulator keeps its data until someone deletes it.
  server.on("workspace.archived", async ({ workspace }) => {
    await ready;
    const held = assignments().filter((a) => a.workspaceId === workspace.id);
    if (!held.length) return;
    for (const { deviceId } of held) {
      // another workspace may have taken it over while an earlier copy turned off
      if (!(await removeAssignment(workspace.id, deviceId))) continue;
      if (isOwned(deviceId))
        await turnOff(deviceId).catch((error) => console.error("turning off", deviceId, error));
    }
    await syncAgentConfigs();
    listing = null;
  });

  server.handle(createRpc, async ({ from, ...workspace }) => {
    await ready;
    let deviceId: string;
    if (from.startsWith("ios:")) {
      const { devices: simulators } = await ios.listIos();
      const source = simulators.find((d) => d.id === from);
      const base = `${source?.name ?? "iPhone"} (${workspace.workspaceName})`;
      // a second copy for one workspace is "… 2", so the panel's switcher tells them apart
      let name = base;
      for (let n = 2; simulators.some((d) => d.name === name); n++) name = `${base} ${n}`;
      const udid = await ios.createIos(from.slice(4), name);
      deviceId = `ios:${udid}`;
      track(deviceId, ios.bootIos(udid));
    } else if (from.startsWith("avd:")) {
      // a read-only instance: runs next to the AVD's own one and forgets its changes when it stops
      const started = await android.launchAvd(from.slice(4), true);
      deviceId = `android:${started.serial}`;
      track(deviceId, started.ready);
    } else {
      throw new Error("Only simulators and emulators can be copied");
    }
    await setOwned(deviceId, true);
    await addAssignment(workspace, deviceId, false);
    await syncAgentConfigs();
    listing = null;
    return { deviceId, message: "Starting a new device for this workspace" };
  });

  server.handle(powerRpc, async ({ deviceId, action }) => {
    await ready;
    try {
      if (action === "boot") {
        if (booting.has(deviceId)) return { deviceId, message: "Already starting" };
        boot(deviceId);
        return { deviceId, message: "Starting" };
      }
      if (action === "shutdown") await turnOff(deviceId);
      else if (isOwned(deviceId)) await deleteOwned(deviceId);
      else throw new Error("Only devices created here can be deleted");
      await syncAgentConfigs();
      return { deviceId, message: action === "shutdown" ? "Turned off" : "Deleted" };
    } finally {
      listing = null;
    }
  });

  server.handle(frameRpc, async ({ deviceId, maxWidth, since }) => {
    try {
      const frame = await frameOf(deviceId);
      if (!frame) return { status: "unavailable" as const, reason: "Waiting for the first picture" };
      if (frame.seq === since) return { status: "same" as const, seq: frame.seq };
      const e = await encode(deviceId, frame, maxWidth);
      return { status: "frame" as const, seq: e.seq, jpeg: e.jpeg, width: e.width, height: e.height };
    } catch (error) {
      return { status: "unavailable" as const, reason: message(error) };
    }
  });

  server.handle(annotateRpc, async ({ deviceId, jpeg, width, height, marks, workspaceId, agentId }, context) => {
    await ready;
    if (!deviceId.startsWith("ios:")) throw new Error("Annotations are for iOS simulators");
    const chat = await context.paseo.agents.ref(agentId).refresh();
    if (!chat || !canReceiveAnnotation(chat.agent, workspaceId))
      throw new Error("Choose an available chat in this workspace");
    // A screenshot destination grants no control over the device.
    if (holderOf(deviceId)?.workspaceId !== workspaceId)
      throw new Error("This device has left the workspace");
    if (width * height > MAX_PIXELS) throw new Error("The screenshot is too large");
    const path = await saveAnnotation(Buffer.from(jpeg, "base64"), width, height, marks);
    return { path, message: "Screenshot saved" };
  });

  server.handle(inputRpc, async ({ deviceId, input }) => {
    if (deviceId.startsWith("ios:")) {
      const udid = deviceId.slice(4);
      if (input.kind === "tap") await ios.iosTap(udid, input.x, input.y, input.holdMs);
      else if (input.kind === "swipe") await ios.iosSwipe(udid, input.from, input.to, input.durationMs);
      else if (input.kind === "text") await ios.iosText(udid, input.text);
      else if (input.kind === "button") await ios.iosButton(udid, input.button);
      else await ios.iosRotate(udid, input.orientation);
      return { ok: true as const };
    }
    const s = await serial(deviceId);
    if (input.kind === "tap") await android.androidTap(s, input.x, input.y, input.holdMs);
    else if (input.kind === "swipe") await android.androidSwipe(s, input.from, input.to, input.durationMs);
    else if (input.kind === "text") await android.androidText(s, input.text);
    else if (input.kind === "button") await android.androidButton(s, input.button);
    else await android.androidRotate(s, input.orientation);
    return { ok: true as const };
  });

  return () => {
    stopDeviceTools();
    stopReaper();
    stopPicker();
    stopImageHelper();
  };
}
