import { usePaseo, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { ExternalLink, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { readSession } from "../shared/devin";
import { connectionSettings, type ConnectionSettings } from "../shared/settings";
import { parseSessionId, workspaceSession, workspaceSessionKey, type WorkspaceSession } from "../shared/workspace";
import { Action, Notice, type PanelProps } from "./panel-controls";
import { InsightsPanel, SessionArtifacts, type SessionRequest } from "./session-panel";
import { WikiPanel } from "./wiki-panel";

const sections = ["Review", "DeepWiki", "Session Insights"] as const;
type Section = typeof sections[number];

function LinkEditor({ link, values, props, save, cancel, saving }: {
  link?: WorkspaceSession;
  values: ConnectionSettings;
  props: PanelProps;
  save: (value: WorkspaceSession) => void;
  cancel: () => void;
  saving: boolean;
}) {
  const { theme } = props;
  const [session, setSession] = useState(link?.sessionId ?? "");
  const [org, setOrg] = useState(link?.orgId ?? values.orgId);
  const [preview, setPreview] = useState(link?.previewUrl ?? "");
  const [invalid, setInvalid] = useState<string>();
  const style = { color: theme.colors.foreground, backgroundColor: theme.colors.surface1, padding: 10, borderRadius: 6 };
  function submit() {
    const sessionId = parseSessionId(session, values.host);
    if (!sessionId) {
      setInvalid("Enter a Devin session link or an ID beginning with devin-.");
      return;
    }
    const orgId = org.trim();
    const sameSession = link?.orgId === orgId && link.sessionId === sessionId;
    const previewUrl = preview.trim();
    const keepPreview = previewUrl && (sameSession || previewUrl !== link?.previewUrl);
    const result = workspaceSession.safeParse({
      sessionId, orgId, ...(keepPreview ? { previewUrl } : {}),
    });
    if (!result.success) {
      setInvalid(result.error.issues[0]?.path[0] === "orgId" ? "Enter a Devin organization ID beginning with org-." : "Enter a valid private Devin preview link.");
      return;
    }
    setInvalid(undefined);
    save(result.data);
  }
  return (
    <View style={{ gap: 8 }}>
      {([
        ["Devin session link or ID", session, setSession],
        ["Devin organization ID", org, setOrg],
        ["Private preview URL (optional)", preview, setPreview],
      ] as const).map(([label, value, setValue]) => (
        <View key={label} style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground }}>{label}</Text>
          <TextInput value={value} onChangeText={setValue} style={style} accessibilityLabel={label}
            editable={!saving} autoCapitalize="none" autoCorrect={false} />
        </View>
      ))}
      {invalid && <Notice text={invalid} theme={theme} />}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Action label={saving ? "Saving…" : "Save session"} onPress={submit} disabled={saving} theme={theme} />
        {link && <Action label="Cancel" onPress={cancel} disabled={saving} theme={theme} />}
      </View>
    </View>
  );
}

function LinkedSession({ props, input, link, section, fallbackUrl }: {
  props: PanelProps;
  input: SessionRequest;
  link: WorkspaceSession;
  section: "Review" | "Session Insights";
  fallbackUrl: string;
}) {
  const { theme, host } = props;
  const read = useRpc(readSession);
  const toast = useToast();
  const session = useQuery({
    queryKey: ["devin-session", host.id, input],
    queryFn: () => read(input),
    retry: false,
  });
  return (
    <View style={{ gap: 16 }}>
      <ExternalLink href={session.data?.url ?? fallbackUrl} onError={() => toast.error("Couldn’t open Devin.")}>
        {session.data?.title || "Open session in Devin"}
      </ExternalLink>
      {session.isError && <Notice text={session.error.message} theme={theme} />}
      {section === "Review"
        ? <SessionArtifacts props={props} input={input} session={session.data} link={link} />
        : <InsightsPanel props={props} input={input} session={session.data} />}
    </View>
  );
}

export function DevinWorkspacePanel(props: PanelProps) {
  const { client, workspaceId, layout, theme } = props;
  const settings = useSettings(connectionSettings);
  const linked = useWorkspace(workspaceId, (workspace) => workspace.metadata[workspaceSessionKey]);
  const link = workspaceSession.safeParse(linked).data;
  const paseo = usePaseo();
  const [section, setSection] = useState<Section>("Review");
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (value: WorkspaceSession | null) =>
      paseo.workspaces.ref(workspaceId).setMetadata({ [workspaceSessionKey]: value }),
    onSuccess: () => setEditing(false),
  });
  const openSettings = () => client.openSettings("connection");
  if (settings.status === "loading") return <Notice text="Loading Devin settings…" theme={theme} />;
  if (settings.status !== "ready") return (
    <Action label="Open Devin settings" onPress={openSettings} theme={theme} />
  );
  const { values, revision } = settings;
  const wikiOrgId = link?.orgId ?? values.orgId;
  const input = link && { orgId: link.orgId, sessionId: link.sessionId, settingsRevision: revision };
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ gap: 20, padding: layout.compact ? 12 : 20 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {sections.map((name) => (
          <Action key={name} label={name} active={section === name} theme={theme} onPress={() => setSection(name)} />
        ))}
      </View>
      <View style={{ display: section === "DeepWiki" ? "flex" : "none" }}>
        <WikiPanel key={`${revision}/${wikiOrgId}`} props={props} settingsRevision={revision} hasToken={!!values.token} orgId={wikiOrgId} />
      </View>
      {section !== "DeepWiki" && (
        <>
          {link && !editing ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <Notice text={link.sessionId} theme={theme} />
              <Action label="Session settings" onPress={() => setEditing(true)} theme={theme} />
              <Action label="Unlink" onPress={() => save.mutate(null)} disabled={save.isPending} theme={theme} />
            </View>
          ) : (
            <LinkEditor link={link} values={values} props={props} save={(value) => save.mutate(value)}
              cancel={() => setEditing(false)} saving={save.isPending} />
          )}
          {save.isError && <Notice text="Couldn’t save this workspace’s Devin session." theme={theme} />}
          {!values.token && <Action label="Set a Devin API token" onPress={openSettings} theme={theme} />}
          {link && input && values.token && (
            <LinkedSession key={`${input.orgId}/${input.sessionId}/${revision}`} props={props} input={input} link={link} section={section}
              fallbackUrl={`https://${values.host}/sessions/${link.sessionId}`} />
          )}
        </>
      )}
    </ScrollView>
  );
}
