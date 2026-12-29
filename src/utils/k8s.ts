/**
 * Thin wrappers around the Kubernetes client. Errors are left to the caller, so a
 * failed call is never mistaken for a successful one.
 */
import * as k8s from "@kubernetes/client-node";
import type { V1Pod } from "@kubernetes/client-node";

let kubeConfig: k8s.KubeConfig | null = null;

function getKubeConfig(): k8s.KubeConfig {
  if (!kubeConfig) {
    kubeConfig = new k8s.KubeConfig();
    // KUBECONFIG or ~/.kube/config when present (local development), else in-cluster
    kubeConfig.loadFromDefault();
  }
  return kubeConfig;
}

const core = () => getKubeConfig().makeApiClient(k8s.CoreV1Api);

export const createExec = () => new k8s.Exec(getKubeConfig());

export const createPod = (namespace: string, body: V1Pod): Promise<V1Pod> =>
  core().createNamespacedPod({ namespace, body });

export const getPod = (namespace: string, name: string): Promise<V1Pod> =>
  core().readNamespacedPod({ namespace, name });

export const listPods = async (namespace: string): Promise<V1Pod[]> =>
  (await core().listNamespacedPod({ namespace })).items;

/** Delete a pod. One that is already gone counts as deleted. */
export async function deletePod(namespace: string, name: string): Promise<void> {
  try {
    await core().deleteNamespacedPod({ namespace, name, gracePeriodSeconds: 1 });
  } catch (error) {
    if ((error as { code?: number }).code !== 404) throw error;
  }
}
