/**
 * The pod behind a public terminal session.
 *
 * Anyone who opens /terminal gets a shell in one of these, so treat its contents as
 * hostile: it runs unprivileged with a read-only root, has hard resource and time
 * limits, and its service account can only read a short list of resources. The Helm
 * chart (portfolio-helm-website, templates/k9s) adds the network policy that keeps it
 * away from everything except the Kubernetes API.
 */
import type { V1Pod } from "@kubernetes/client-node";
import type { K9sConfig } from "../config/app-config";

export const TERMINAL_CONTAINER = "k9s";
export const TERMINAL_APP_LABEL = "portfolio-terminal";

/** Pods this service creates now, and the prefix earlier versions used. */
export const TERMINAL_POD_PREFIXES = ["terminal-", "k9s-"];

const HOME = "/home/visitor";
const USER_ID = 10001;

const lockedDown = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
};

export function buildTerminalPod(config: K9sConfig, maxSessionSeconds: number): V1Pod {
  return {
    metadata: {
      generateName: TERMINAL_POD_PREFIXES[0],
      labels: { app: TERMINAL_APP_LABEL },
    },
    spec: {
      serviceAccountName: config.rbacServiceAccount,
      restartPolicy: "Never",
      // Backstop: Kubernetes stops the pod even if this API never gets to delete it
      activeDeadlineSeconds: maxSessionSeconds + 120,
      terminationGracePeriodSeconds: 1,
      enableServiceLinks: false,
      hostname: "homelab",
      securityContext: {
        runAsNonRoot: true,
        runAsUser: USER_ID,
        runAsGroup: USER_ID,
        fsGroup: USER_ID,
        seccompProfile: { type: "RuntimeDefault" },
      },
      initContainers: [
        {
          name: "setup-kubeconfig",
          image: "busybox:1.37",
          command: ["/bin/sh", "/mnt/script/write-kubeconfig.sh"],
          securityContext: lockedDown,
          resources: {
            requests: { cpu: "10m", memory: "16Mi" },
            limits: { cpu: "100m", memory: "32Mi" },
          },
          volumeMounts: [
            { name: "kubeconfig", mountPath: "/kube" },
            { name: "scripts", mountPath: "/mnt/script", readOnly: true },
          ],
        },
      ],
      containers: [
        {
          name: TERMINAL_CONTAINER,
          image: config.image,
          // Idles until the API execs a shell into it. Its output goes nowhere: otherwise a
          // visitor could write to it through /proc and fill the node's disk with pod logs.
          command: ["/bin/sh", "-c", `exec sleep ${maxSessionSeconds + 120} </dev/null >/dev/null 2>&1`],
          workingDir: HOME,
          securityContext: lockedDown,
          env: [
            { name: "HOME", value: HOME },
            { name: "USER", value: "visitor" }, // k9s won't start without one
            { name: "KUBECONFIG", value: "/kube/config" },
            { name: "K9S_CONFIG_DIR", value: `${HOME}/.k9s` },
            { name: "TERM", value: "xterm-256color" },
            { name: "COLORTERM", value: "truecolor" },
            { name: "PS1", value: "visitor@homelab:\\w\\$ " },
          ],
          resources: config.resources,
          volumeMounts: [
            { name: "kubeconfig", mountPath: "/kube", readOnly: true },
            { name: "home", mountPath: HOME },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ],
      // The root filesystem is read-only, so these are all the storage there is. They live in
      // memory because that makes the size a hard limit, counted against the pod's own memory.
      // On disk it is only checked now and then, and a visitor can write gigabytes in between.
      volumes: [
        { name: "scripts", configMap: { name: "k9s-scripts" } },
        { name: "kubeconfig", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
        { name: "home", emptyDir: { medium: "Memory", sizeLimit: "32Mi" } },
        { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
      ],
    },
  };
}
