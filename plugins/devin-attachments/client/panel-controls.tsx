import { useAgent, useAgents, type PluginClientContext, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

export type PanelProps = PluginWorkspacePanelProps & { client: PluginClientContext };
export type Theme = PanelProps["theme"];

export function Action({ label, onPress, disabled, active, theme }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  active?: boolean;
  theme: Theme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected: active }}
      onPress={onPress}
      disabled={disabled}
      style={{ alignSelf: "flex-start", backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
        borderRadius: 6, paddingHorizontal: 12, paddingVertical: 8, opacity: disabled ? 0.5 : 1 }}
    >
      <Text style={{ color: active ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

export function Notice({ text, theme }: { text: string; theme: Theme }) {
  return <Text selectable style={{ color: theme.colors.foregroundMuted }}>{text}</Text>;
}

function DraftTarget({ id, theme, select }: { id: string; theme: Theme; select: () => void }) {
  const name = useAgent(id, (agent) => agent.title || agent.provider);
  return <Action label={`${name ?? "Conversation"} · ${id.slice(0, 8)}`} onPress={select} theme={theme} />;
}

export function DraftActions({ text, props }: { text: string; props: PanelProps }) {
  const { client, theme, host, workspaceId } = props;
  const toast = useToast();
  const [choosing, setChoosing] = useState(false);
  const agents = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && !agent.background && agent.status !== "closed",
    orderBy: ["lastActivityAt", "desc"],
  });
  useEffect(() => {
    if (!agents.length) setChoosing(false);
  }, [agents.length]);
  function append(agentId: string) {
    try {
      const [composer] = client.composers({ agentId });
      if (!composer) throw new Error();
      composer.setPrompt(composer.prompt ? `${composer.prompt}\n\n${text}` : text);
      setChoosing(false);
      toast.show("Added to draft.");
    } catch {
      toast.error("That conversation’s draft is unavailable.");
    }
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Action label="Copy" theme={theme} onPress={() => {
          void copyText(text).then(() => toast.show("Copied.")).catch(() => toast.error("Couldn’t copy the text."));
        }} />
        {!!agents.length && (
          <Action label={choosing ? "Cancel" : "Add to draft"} theme={theme} onPress={() => setChoosing(!choosing)} />
        )}
      </View>
      {choosing && agents.map(({ id }) => <DraftTarget key={id} id={id} theme={theme} select={() => append(id)} />)}
    </View>
  );
}
