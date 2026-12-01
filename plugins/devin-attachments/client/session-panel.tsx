import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Platform, Text, View } from "react-native";
import { readArtifacts, readInsights, readPreviews, readSession, startInsights } from "../shared/devin";
import type { WorkspaceSession } from "../shared/workspace";
import { Attachment } from "./attachment-message";
import { Action, DraftActions, Notice, type PanelProps } from "./panel-controls";

export type SessionRequest = RpcInput<typeof readSession>;
type Session = RpcOutput<typeof readSession>;
type Artifact = RpcOutput<typeof readArtifacts>[number];

function ArtifactPreview({ file, props, input }: { file: Artifact; props: PanelProps; input: SessionRequest }) {
  const { host, theme } = props;
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Notice text={file.filename} theme={theme} />
      {open ? (
        <Attachment
          href={file.url}
          input={{ attachmentId: file.id, orgId: input.orgId, sessionId: input.sessionId, filename: file.filename }}
          hintedContentType={file.contentType}
          hostId={host.id}
          settingsRevision={input.settingsRevision}
          theme={theme}
        />
      ) : <Action label="Open file" theme={theme} onPress={() => setOpen(true)} />}
    </View>
  );
}

export function SessionArtifacts({ props, input, session, link }: {
  props: PanelProps;
  input: SessionRequest;
  session?: Session;
  link: WorkspaceSession;
}) {
  const { theme, host, navigation, workspaceId } = props;
  const toast = useToast();
  const listFiles = useRpc(readArtifacts);
  const listPreviews = useRpc(readPreviews);
  const artifacts = useQuery({
    queryKey: ["devin-artifacts", host.id, input],
    queryFn: () => listFiles(input),
    retry: false,
  });
  const previews = useInfiniteQuery({
    queryKey: ["devin-previews", host.id, input],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listPreviews({ ...input, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.next,
    retry: false,
  });
  const urls = [...new Set([...(link.previewUrl ? [link.previewUrl] : []), ...previews.data?.pages.flatMap((page) => page.urls) ?? []])];
  return (
    <View style={{ gap: 20 }}>
      {!!session?.pullRequests.length && (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Pull requests</Text>
          {session.pullRequests.map((pr) => (
            <ExternalLink key={pr.url} href={pr.url} onError={() => toast.error("Couldn’t open the pull request.")}>
              {pr.url}{pr.state ? ` · ${pr.state}` : ""}
            </ExternalLink>
          ))}
        </View>
      )}
      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Live previews</Text>
        {urls.map((url) => {
          const label = url.replace(/^https:\/\//, "");
          if (!navigation?.openBrowser) {
            return <ExternalLink key={url} href={url} onError={() => toast.error("Couldn’t open the preview.")}>{label}</ExternalLink>;
          }
          return (
            <Action key={url} label={label} theme={theme} onPress={() => {
              try {
                navigation.openBrowser?.({ url, workspaceId, serverId: host.id });
              } catch {
                toast.error("Couldn’t open the preview.");
              }
            }} />
          );
        })}
        {previews.isPending && <Notice text="Looking for preview links…" theme={theme} />}
        {previews.isError && <Notice text={previews.error.message} theme={theme} />}
        {!urls.length && previews.isSuccess && <Notice text="No preview links found. You can paste a link in Session settings." theme={theme} />}
        {previews.hasNextPage && (
          <Action label="Look in more messages" theme={theme} disabled={previews.isFetchingNextPage}
            onPress={() => void previews.fetchNextPage()} />
        )}
      </View>
      <View style={{ gap: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Recordings and files</Text>
        {artifacts.isPending && <Notice text="Loading Devin files…" theme={theme} />}
        {artifacts.isError && <Notice text={artifacts.error.message} theme={theme} />}
        {artifacts.data?.length === 0 && <Notice text="Devin has shared no files in this session." theme={theme} />}
        {artifacts.data?.map((file) =>
          Platform.OS === "web" ? (
            <ArtifactPreview key={file.id} file={file} props={props} input={input} />
          ) : (
            <ExternalLink key={file.id} href={file.url} onError={() => toast.error("Couldn’t open the file.")}>{file.filename}</ExternalLink>
          ),
        )}
      </View>
    </View>
  );
}

export function InsightsPanel({ props, input, session }: { props: PanelProps; input: SessionRequest; session?: Session }) {
  const { host, theme } = props;
  const read = useRpc(readInsights);
  const generate = useRpc(startInsights);
  const [generationStartedAt, setGenerationStartedAt] = useState(0);
  function waitingForAnalysis(state: { data?: RpcOutput<typeof readInsights>; dataUpdatedAt: number }) {
    const status = state.data?.status;
    const finished = state.dataUpdatedAt >= generationStartedAt && (status === "completed" || status === "failed");
    return status === "started" || (generationStartedAt > 0 && Date.now() - generationStartedAt < 120_000 && !finished);
  }
  const insights = useQuery({
    queryKey: ["devin-insights", host.id, input],
    queryFn: () => read(input),
    refetchInterval: (query) => waitingForAnalysis(query.state) ? 5000 : false,
    retry: false,
  });
  const start = useMutation({
    mutationFn: () => generate(input),
    onSuccess: () => {
      setGenerationStartedAt(Date.now());
      void insights.refetch();
    },
  });
  if (waitingForAnalysis(insights)) return <Notice text="Devin is generating insights…" theme={theme} />;
  if (insights.isPending) return <Notice text="Loading Session Insights…" theme={theme} />;
  if (insights.isError) return <Notice text={insights.error.message} theme={theme} />;
  const { issues, status, suggestedPrompt } = insights.data;
  const finished = session?.status === "exit" || session?.status === "error";
  const readyToGenerate = finished && (status === "missing" || status === "failed");
  return (
    <View style={{ gap: 12 }}>
      {status === "missing" && <Notice text={finished ? "No insights have been generated." : "Insights are available after the session ends."} theme={theme} />}
      {status === "failed" && <Notice text="The last analysis failed." theme={theme} />}
      {readyToGenerate && <Action label="Generate insights" theme={theme} disabled={start.isPending} onPress={() => start.mutate()} />}
      {start.isError && <Notice text={start.error.message} theme={theme} />}
      {issues.map(({ label, impact, description }, index) => (
        <View key={index} style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{label} · {impact}</Text>
          <Notice text={description} theme={theme} />
        </View>
      ))}
      {status === "completed" && !issues.length && !suggestedPrompt &&
        <Notice text="Devin returned no issues or suggested prompt." theme={theme} />}
      {suggestedPrompt && (
        <View style={{ gap: 10 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Suggested prompt</Text>
          <Markdown>{suggestedPrompt}</Markdown>
          <DraftActions text={suggestedPrompt} props={props} />
        </View>
      )}
    </View>
  );
}
