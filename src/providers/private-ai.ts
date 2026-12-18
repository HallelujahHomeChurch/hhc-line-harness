export type PrivateBinding = { origin: string; token: string };
export function validateBinding({ origin, token }: PrivateBinding) {
  if (
    !/^https:\/\/hhc-ai-api\.internal(?:\.[a-z0-9-]+\.[a-z0-9-]+\.azurecontainerapps\.io)?$/.test(
      origin,
    ) ||
    new URL(origin).origin !== origin ||
    !/^[a-zA-Z0-9_.~-]{32,256}$/.test(token)
  )
    throw Error("invalid_private_binding");
}
export function privateMode(env: NodeJS.ProcessEnv) {
  return ["HHC_AI_URL", "HHC_AI_LINE_TOKEN", "HHC_AI_EMBEDDING_TOKEN"].some(
    (k) => env[k] !== undefined,
  );
}
export function readBinding(
  env: NodeJS.ProcessEnv,
  caller: "LINE" | "EMBEDDING",
) {
  const key = "HHC_AI_" + caller + "_TOKEN";
  const binding = { origin: env.HHC_AI_URL ?? "", token: env[key] ?? "" };
  validateBinding(binding);
  if (
    [
      "OPENAI_API_KEY",
      "OPENAI_PROXY_URL",
      "AZURE_OPENAI_API_KEY",
      "AZURE_OPENAI_ENDPOINT",
    ].some((k) => env[k] !== undefined) ||
    Object.entries(env).some(
      ([k, v]) => k !== key && v?.trim() === binding.token,
    )
  )
    throw Error("mixed_private_binding");
  return binding;
}
