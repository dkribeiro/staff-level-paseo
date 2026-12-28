// The setup data the screens share.
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  answerSetupRequestRpc,
  endSetupAgentRpc,
  readSetupAgentRpc,
  readSetupRpc,
  saveSetupRpc,
  skipQuestionRpc,
  skipRestRpc,
  startSetupAgentRpc,
  type FeaturesChange,
  type Helper,
  type SetupAgentStatus,
  type SetupSnapshot,
} from "../shared/features";
import { providerEntriesRpc } from "../shared/usage";
import { formIsOld, setupBusy } from "./setup-view";

export const setupKey = ["staff-level-paseo", "setup"] as const;

const RUNNING_REFRESH_MS = 5_000;
// The server refuses requests while it starts, so a failed read is tried again.
const FAILED_REFRESH_MS = 15_000;
// A read runs the harnesses' command lines, so screens opened one after another share it.
const STALE_MS = 30_000;

export function useSetup() {
  const readSetup = useRpc(readSetupRpc);
  return useQuery({
    queryKey: setupKey,
    queryFn: (): Promise<SetupSnapshot> => readSetup({}),
    staleTime: STALE_MS,
    refetchInterval: (query) => {
      if (query.state.status === "error") return FAILED_REFRESH_MS;
      return query.state.data && setupBusy(query.state.data) ? RUNNING_REFRESH_MS : false;
    },
    retry: false,
  });
}

export function useRefreshSetup() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: setupKey });
}

export function useSaveSetup() {
  const saveSetup = useRpc(saveSetupRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: FeaturesChange) => saveSetup(change),
    onSuccess(features) {
      queryClient.setQueryData<SetupSnapshot>(setupKey, (data) => data && { ...data, features });
      // The counts follow in a slow read, which does not keep the controls disabled.
      void queryClient.invalidateQueries({ queryKey: setupKey });
    },
  });
}

const agentKey = ["staff-level-paseo", "setup-agent"] as const;
const AGENT_REFRESH_MS = 4_000;

/** The setup agent, followed while it works. The form is read again after each choice it saves. */
export function useSetupAgent() {
  const readAgent = useRpc(readSetupAgentRpc);
  const refresh = useRefreshSetup();
  const agent = useQuery({
    queryKey: agentKey,
    queryFn: () => readAgent({}),
    refetchInterval: (query) => {
      if (query.state.status === "error") return FAILED_REFRESH_MS;
      return query.state.data?.state === "active" ? AGENT_REFRESH_MS : false;
    },
    retry: false,
  });
  const seen = useRef<SetupAgentStatus | null | undefined>(undefined);
  const { data } = agent;
  useEffect(() => {
    if (data === undefined) return;
    if (formIsOld(seen.current, data)) void refresh();
    seen.current = data;
  });
  return agent;
}

export function useStartSetupAgent() {
  const startAgent = useRpc(startSetupAgentRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (choice: Helper) => startAgent(choice),
    onSuccess: (agent) => queryClient.setQueryData(agentKey, agent),
    // The request can fail after the agent was started.
    onError: () => queryClient.invalidateQueries({ queryKey: agentKey }),
  });
}

export function useEndSetupAgent() {
  const endAgent = useRpc(endSetupAgentRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => endAgent({}),
    onSuccess: (agent) => queryClient.setQueryData(agentKey, agent),
  });
}

/** The press of a button that the setup agent asked for. */
export function useAnswerSetupRequest() {
  const answerRequest = useRpc(answerSetupRequestRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (answer: { id: string; yes: boolean }) => answerRequest(answer),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: agentKey }),
      queryClient.invalidateQueries({ queryKey: setupKey }),
    ]),
  });
}

/** Leaves one question as it is, or with null every open one, which ends the setup. */
export function useSkip() {
  const skipQuestion = useRpc(skipQuestionRpc);
  const skipRest = useRpc(skipRestRpc);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (question: string | null) => (question === null ? skipRest({}) : skipQuestion({ question })),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: setupKey }),
      queryClient.invalidateQueries({ queryKey: agentKey }),
    ]),
  });
}

const LOADING_REFRESH_MS = 3_000;

/** Paseo's providers, for their names and models. */
export function useProviders() {
  // Through the plugin's server: see screenProviders.
  const readProviders = useRpc(providerEntriesRpc);
  return useQuery({
    queryKey: ["staff-level-paseo", "providers"],
    queryFn: () => readProviders({}),
    refetchInterval: (query) => (
      query.state.data?.some(({ status }) => status === "loading") ? LOADING_REFRESH_MS : false
    ),
    retry: false,
  });
}
