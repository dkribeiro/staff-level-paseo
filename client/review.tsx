import { type PluginClientContext, type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import {
  answerProposalRpc,
  readReviewRpc,
  removeKeepRpc,
  runReviewRpc,
  type Proposal,
  type ProposalAnswer,
  type ReviewSnapshot,
  type SetupSnapshot,
} from "../shared/features";
import { acceptText, answersFor, evidenceLink, keepLabel, kindLabel, nextRunText, proposalsIn, runBlocker } from "./review-view";
import { setupKey, useSetup } from "./setup-data";
import {
  Button,
  Buttons,
  CompactContext,
  Failure,
  Note,
  REVIEW_SCREEN_ID,
  SETUP_SCREEN_ID,
  type Theme,
} from "./setup-ui";
import { dateLabel, shortPath } from "./setup-view";

const TITLE = "Weekly review";
const ICON = "CalendarCheck";
const reviewKey = ["staff-level-paseo", "review"] as const;
const RUNNING_REFRESH_MS = 5_000;
const IDLE_REFRESH_MS = 60_000;

type Navigation = PluginScreenProps["navigation"];

const ANSWER_LABELS: Record<ProposalAnswer, string> = { accept: "Accept", reject: "Reject", keep: "Keep forever" };

function Card({ theme, title, children }: { theme: Theme; title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8, padding: 14, borderRadius: 10, backgroundColor: theme.colors.surface1 }}>
      <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function Evidence({ theme, evidence, navigation }: { theme: Theme; evidence: string; navigation: Navigation }) {
  const link = evidenceLink(evidence);
  if (link.kind === "url") {
    return (
      <ExternalLink href={link.href} accessibilityLabel={`Open evidence ${evidence}`}>
        {evidence}
      </ExternalLink>
    );
  }
  return (
    <View style={{ gap: 4, alignItems: "flex-start" }}>
      <Text selectable accessibilityLabel={evidence} style={{ color: theme.colors.foregroundMuted }}>
        {shortPath(evidence, 5)}
      </Text>
      {link.kind === "agent" && navigation ? (
        <Button
          theme={theme}
          label="Open agent"
          accessibilityLabel={`Open the agent behind ${evidence}`}
          onPress={() => navigation.openAgent({ agentId: link.agentId })}
        />
      ) : null}
    </View>
  );
}

interface OpenProposalProps {
  theme: Theme;
  proposal: Proposal;
  navigation: Navigation;
  busy: boolean;
  hasModel: boolean;
  acceptAsks: boolean;
  onAnswer(answer: ProposalAnswer): void;
}

function OpenProposal({ theme, proposal, navigation, busy, hasModel, acceptAsks, onAnswer }: OpenProposalProps) {
  return (
    <Card theme={theme} title={proposal.title}>
      <Note theme={theme}>{kindLabel(proposal.kind)} · {proposal.target}</Note>
      {[["Why", proposal.why], ["Change", proposal.change]].map(([heading, text]) => (
        <View key={heading} style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{heading}</Text>
          <Text style={{ color: theme.colors.foreground }}>{text}</Text>
        </View>
      ))}
      {proposal.evidence.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Note theme={theme}>Evidence</Note>
          {proposal.evidence.map((evidence) => (
            <Evidence key={evidence} theme={theme} evidence={evidence} navigation={navigation} />
          ))}
        </View>
      ) : null}
      {/* Without the question, the sentence is a warning and is not muted. */}
      <Text style={{ color: acceptAsks ? theme.colors.foregroundMuted : theme.colors.foreground }}>
        {acceptText(acceptAsks)}
      </Text>
      <Buttons>
        {answersFor(proposal.kind).map((answer) => (
          <Button
            key={answer}
            theme={theme}
            primary={answer === "accept"}
            label={ANSWER_LABELS[answer]}
            accessibilityLabel={`${ANSWER_LABELS[answer]}: ${proposal.title}`}
            disabled={busy || (answer === "accept" && !hasModel)}
            onPress={() => onAnswer(answer)}
          />
        ))}
      </Buttons>
    </Card>
  );
}

function AcceptedList({ theme, proposals, navigation }: { theme: Theme; proposals: Proposal[]; navigation: Navigation }) {
  if (proposals.length === 0) return null;
  return (
    <Card theme={theme} title="Accepted">
      {proposals.map((proposal) => (
        <View key={proposal.id} style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground }}>{proposal.title}</Text>
          {proposal.agentId && navigation ? (
            <View style={{ alignSelf: "flex-start" }}>
              <Button
                theme={theme}
                label="Open agent"
                accessibilityLabel={`Open the agent of ${proposal.title}`}
                onPress={() => navigation.openAgent({ agentId: proposal.agentId! })}
              />
            </View>
          ) : null}
        </View>
      ))}
    </Card>
  );
}

function KeptList({ theme, items }: { theme: Theme; items: string[] }) {
  const removeKeep = useRpc(removeKeepRpc);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (item: string) => removeKeep({ item }),
    onSuccess(features) {
      queryClient.setQueryData<SetupSnapshot>(setupKey, (data) => data && { ...data, features });
    },
  });
  return (
    <Card theme={theme} title="Kept forever">
      {items.length === 0 ? <Note theme={theme}>Unused skills and tools that you keep forever are listed here.</Note> : null}
      {items.map((item) => (
        <View key={item} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>{keepLabel(item)}</Text>
          <Button
            theme={theme}
            label="Remove"
            accessibilityLabel={`Stop keeping ${keepLabel(item)}`}
            disabled={remove.isPending}
            onPress={() => remove.mutate(item)}
          />
        </View>
      ))}
      <Failure theme={theme} error={remove.error} />
    </Card>
  );
}

function ReviewScreen({ theme, layout, navigation, openScreen }: PluginScreenProps) {
  const readReview = useRpc(readReviewRpc);
  const runReview = useRpc(runReviewRpc);
  const answerProposal = useRpc(answerProposalRpc);
  const queryClient = useQueryClient();
  const review = useQuery({
    queryKey: reviewKey,
    queryFn: (): Promise<ReviewSnapshot> => readReview({}),
    refetchInterval: (query) => (query.state.data?.running ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS),
    retry: false,
  });
  // The model choice, the schedule switch and the kept items.
  const setup = useSetup();
  const show = (snapshot: ReviewSnapshot) => queryClient.setQueryData<ReviewSnapshot>(reviewKey, snapshot);
  const run = useMutation({ mutationFn: () => runReview({}), onSuccess: show });
  const answer = useMutation({
    mutationFn: (input: { id: string; answer: ProposalAnswer }) => answerProposal(input),
    onSuccess(snapshot, { answer: given }) {
      show(snapshot);
      if (given === "keep") void queryClient.invalidateQueries({ queryKey: setupKey });
    },
  });

  // Without the setup read, a missing model would not be known yet, and Run now would be offered.
  const data = setup.isPending ? undefined : review.data;
  const features = setup.data?.features;
  // While the choice is unread, the server is the one to refuse.
  const hasModel = features?.helper !== null;
  const blocker = runBlocker({ running: (data?.running ?? false) || run.isPending, hasModel });
  const open = proposalsIn(data?.proposals ?? [], "open");
  const toSetup = () => openScreen({ screenId: SETUP_SCREEN_ID });

  return (
    <CompactContext.Provider value={layout.compact}>
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 14 }}
      >
        <Note theme={theme}>
          Once a week an agent reads your agents' summaries and usage and proposes changes to tools and skills. Nothing
          changes until you accept.
        </Note>
        {/* While the server refuses every request, both reads fail with the same sentence. */}
        <Failure theme={theme} error={review.error ?? setup.error} />
        {!data && !review.error ? <Note theme={theme}>Loading…</Note> : null}
        {data ? (
          <>
            {hasModel ? null : (
              <Card theme={theme} title="No model chosen">
                <Text style={{ color: theme.colors.foreground }}>
                  Nothing runs until you choose a model for the plugin's own agents. The weekly review uses your plan.
                </Text>
                <Buttons>
                  <Button theme={theme} primary label="Open setup" onPress={toSetup} />
                </Buttons>
              </Card>
            )}
            <Card theme={theme} title="Schedule">
              <Text style={{ color: theme.colors.foreground }}>
                Last run: {data.lastRunAt ? dateLabel(data.lastRunAt) : "Never"}
              </Text>
              {features ? (
                <Text style={{ color: theme.colors.foreground }}>
                  Next run: {nextRunText({
                    enabled: features.review.enabled,
                    hasModel,
                    lastRunAt: data.lastRunAt,
                    installedAt: features.installedAt,
                    now: Date.now(),
                    date: dateLabel,
                  })}
                </Text>
              ) : null}
              {data.running ? <Note theme={theme}>A review is running.</Note> : null}
              {data.notes.map((note) => <Note key={note} theme={theme}>{note}</Note>)}
              {/* Without a model, the server's error says what the card above already says. */}
              <Failure theme={theme} error={hasModel ? data.error : null} />
              {hasModel ? (
                <Buttons>
                  <Button
                    theme={theme}
                    primary
                    label={run.isPending ? "Starting…" : "Run now"}
                    accessibilityLabel="Run the weekly review now"
                    disabled={blocker !== null}
                    onPress={() => run.mutate()}
                  />
                  {features && !features.review.enabled ? (
                    <Button theme={theme} label="Open setup" onPress={toSetup} />
                  ) : null}
                </Buttons>
              ) : null}
              <Failure theme={theme} error={run.error} />
            </Card>
            <Failure theme={theme} error={answer.error} />
            {open.length === 0 ? <Note theme={theme}>No proposals to answer.</Note> : null}
            {open.map((proposal) => (
              <OpenProposal
                key={proposal.id}
                theme={theme}
                proposal={proposal}
                navigation={navigation}
                busy={answer.isPending}
                hasModel={hasModel}
                acceptAsks={data.acceptAsks}
                onAnswer={(value) => answer.mutate({ id: proposal.id, answer: value })}
              />
            ))}
            <AcceptedList theme={theme} proposals={proposalsIn(data.proposals, "accepted")} navigation={navigation} />
            {features ? <KeptList theme={theme} items={features.keep} /> : null}
          </>
        ) : null}
      </ScrollView>
    </CompactContext.Provider>
  );
}

export function registerReview(client: PluginClientContext): () => void {
  const removers = [
    client.addScreen({ id: REVIEW_SCREEN_ID, title: TITLE, Component: ReviewScreen }),
    client.addCommandCenterItem({
      id: "open-weekly-review",
      title: "Open weekly review",
      icon: ICON,
      keywords: ["review", "proposals", "skills", "tools", "unused"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: REVIEW_SCREEN_ID });
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
