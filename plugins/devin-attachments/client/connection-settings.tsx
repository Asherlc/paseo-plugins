import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text } from "react-native";
import { defaultAttachmentHost } from "../shared/attachments";
import { connectionSettings, type ConnectionSettings } from "../shared/settings";

type SettingsState = ReturnType<typeof useSettings<typeof connectionSettings.schema>>;
type ReadySettings = Extract<SettingsState, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

export function ConnectionSettingsScreen({ host, theme }: PluginSurfaceProps) {
  const settings = useSettings(connectionSettings);
  if (settings.status === "loading") {
    return <Text style={{ color: theme.colors.foregroundMuted }}>Loading Devin settings…</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Devin connection">
        <SettingsAction
          label="Settings unavailable"
          actionLabel="Reload"
          onPress={() => void settings.reload()}
        />
        {settings.status === "invalid" && (
          <SettingsAction
            label="Reset connection settings"
            actionLabel="Reset"
            hint="Clears the saved token and connection fields."
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        )}
      </SettingsSection>
    );
  }
  return <ConnectionForm key={host.id} settings={settings} theme={theme} />;
}

function ConnectionForm({ settings, theme }: { settings: ReadySettings; theme: Theme }) {
  const [draft, setDraft] = useState<{ values: ConnectionSettings; revision: string }>();
  const [formVersion, setFormVersion] = useState(0);
  const [saved, setSaved] = useState(false);
  const tokenInput = useRef<SettingsInputHandle>(null);
  const values = draft?.values ?? settings.values;
  const parsed = connectionSettings.schema.safeParse(values);
  const issues = parsed.success ? [] : parsed.error.issues;
  const errorFor = (field: keyof ConnectionSettings) =>
    issues.find((issue) => issue.path[0] === field)?.message;
  const conflict = draft !== undefined && draft.revision !== settings.revision;
  const tokenHint = !settings.values.token
    ? "Use a Devin v3 token with ViewOrgSessions access."
    : values.token
      ? "A token is saved. Enter a replacement to rotate it."
      : "The token will be cleared when you save.";

  function edit(field: keyof ConnectionSettings, value: string) {
    setSaved(false);
    setDraft((current) => ({
      values: { ...(current?.values ?? settings.values), [field]: value },
      revision: current?.revision ?? settings.revision,
    }));
  }

  function clearDraft() {
    setDraft(undefined);
    setFormVersion((version) => version + 1);
  }

  async function save() {
    if (!draft || !parsed.success || conflict) return;
    if (await settings.save(parsed.data, draft.revision)) {
      clearDraft();
      setSaved(true);
    }
  }

  return (
    <SettingsSection title="Devin connection">
      <SettingsCard key={`${draft?.revision ?? settings.revision}:${formVersion}`}>
        <SettingsInput
          ref={tokenInput}
          label="Devin API token"
          hint={tokenHint}
          placeholder="Enter API token"
          error={errorFor("token")}
          secureTextEntry
          disabled={settings.saving}
          onChangeText={(token) => edit("token", token.trim() || settings.values.token)}
        />
        {values.token && settings.values.token ? (
          <SettingsAction
            label="Clear saved token"
            actionLabel="Clear"
            disabled={settings.saving}
            onPress={() => {
              tokenInput.current?.replaceText("");
              edit("token", "");
            }}
          />
        ) : null}
        <SettingsInput
          label="Attachment hostname"
          initialValue={values.host}
          placeholder={defaultAttachmentHost}
          error={errorFor("host")}
          disabled={settings.saving}
          onChangeText={(host) => edit("host", host)}
        />
        <SettingsInput
          label="Default organization ID"
          hint="Optional. Used for HTTPS links that don’t specify an organization."
          initialValue={values.orgId}
          placeholder="org-…"
          error={errorFor("orgId")}
          disabled={settings.saving}
          onChangeText={(orgId) => edit("orgId", orgId)}
        />
        <SettingsInput
          label="Default session ID"
          hint="Optional. Used to look up the filename for a bare Devin attachment link."
          initialValue={values.sessionId}
          placeholder="devin-…"
          error={errorFor("sessionId")}
          disabled={settings.saving}
          onChangeText={(sessionId) => edit("sessionId", sessionId)}
        />
      </SettingsCard>
      <SettingsAction
        label="Save connection settings"
        actionLabel={settings.saving ? "Saving…" : "Save"}
        disabled={!draft || !parsed.success || conflict || settings.saving}
        onPress={() => void save()}
      />
      {draft && (
        <SettingsAction
          label={conflict ? "Settings changed in another window." : "Discard edits"}
          actionLabel="Discard"
          disabled={settings.saving}
          onPress={clearDraft}
        />
      )}
      {saved && <Text style={{ color: theme.colors.foregroundMuted }}>Settings saved.</Text>}
      {draft && settings.saveError && !conflict && (
        <Text style={{ color: theme.colors.foreground }}>Couldn’t save Devin settings. Try again.</Text>
      )}
    </SettingsSection>
  );
}
