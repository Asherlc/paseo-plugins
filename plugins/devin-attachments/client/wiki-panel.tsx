import type { SubscriptionInput } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Markdown, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { askDeepWiki, detectRepository } from "../shared/devin";
import { repoSlug } from "../shared/workspace";
import { Action, DraftActions, Notice, type PanelProps } from "./panel-controls";

type WikiRequest = SubscriptionInput<typeof askDeepWiki>;

function WikiResult({ input, props, cancel }: {
  input: WikiRequest;
  props: PanelProps;
  cancel: () => void;
}) {
  const [result, setResult] = useState<{ answer: string } | { error: string }>();
  const subscription = useSubscription(askDeepWiki, input, setResult);
  if (result && "answer" in result) return (
    <View style={{ gap: 12 }}>
      <Markdown>{result.answer}</Markdown>
      <DraftActions text={result.answer} props={props} />
    </View>
  );
  if (result && "error" in result) return <Notice text={result.error} theme={props.theme} />;
  if (subscription.status === "error" || subscription.status === "closed") {
    return <Notice text="The DeepWiki request ended before returning an answer." theme={props.theme} />;
  }
  return (
    <View style={{ gap: 8 }}>
      <Notice text="Asking DeepWiki…" theme={props.theme} />
      <Action label="Cancel" theme={props.theme} onPress={cancel} />
    </View>
  );
}

export function WikiPanel({ props, settingsRevision, hasToken, orgId }: {
  props: PanelProps;
  settingsRevision: string;
  hasToken: boolean;
  orgId?: string;
}) {
  const { host, workspaceId, theme } = props;
  const detect = useRpc(detectRepository);
  const detected = useQuery({
    queryKey: ["wiki-repo", host.id, workspaceId],
    queryFn: () => detect({ workspaceId }),
    retry: false,
  });
  const [repoEdit, setRepoEdit] = useState<string>();
  const [question, setQuestion] = useState("");
  const [service, setService] = useState<WikiRequest["service"]>("devin");
  const [job, setJob] = useState<{ id: number; input: WikiRequest }>();
  const repo = repoEdit ?? detected.data ?? "";
  const validRepo = repoSlug.safeParse(repo);
  const questionText = question.trim();
  const inputStyle = { color: theme.colors.foreground, backgroundColor: theme.colors.surface1, borderRadius: 6, padding: 10 };
  return (
    <View style={{ gap: 12 }}>
      <TextInput value={repo} onChangeText={setRepoEdit} style={inputStyle} accessibilityLabel="GitHub repository"
        placeholder="GitHub repository (owner/repo)" placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none" autoCorrect={false} />
      <TextInput value={question} onChangeText={setQuestion} style={inputStyle} accessibilityLabel="DeepWiki question"
        placeholder="Ask a question about this repository" placeholderTextColor={theme.colors.foregroundMuted}
        multiline maxLength={2000} />
      <SettingsSelect label="Service" value={service}
        options={[{ label: "Devin", value: "devin" }, { label: "Public DeepWiki", value: "public" }]}
        onValueChange={(value) => setService(value === "devin" ? "devin" : "public")} />
      {service === "public" && <Notice text="Public DeepWiki receives the repository name and question. Use it for public repositories." theme={theme} />}
      {service === "devin" && !hasToken && <Notice text="Set a Devin API token in Settings to query private repositories." theme={theme} />}
      <Action label={service === "public" ? "Ask Public DeepWiki" : "Ask DeepWiki"} theme={theme}
        disabled={!validRepo.success || !questionText || (service === "devin" && !hasToken)}
        onPress={() => {
          if (!validRepo.success) return;
          const input = { repo: validRepo.data, question: questionText, service, settingsRevision, ...(orgId ? { orgId } : {}) };
          setJob((previous) => ({ id: (previous?.id ?? 0) + 1, input }));
        }} />
      {job && <WikiResult key={job.id} input={job.input} props={props} cancel={() => setJob(undefined)} />}
    </View>
  );
}
