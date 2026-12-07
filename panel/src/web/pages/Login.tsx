import { useState, type FormEvent } from "react";
import { api, errorText } from "../api";
import { Alert, Button, Card, Field, Logo } from "../ui";

export function Login({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/login", { body: { username, password } });
      onLogin();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-4">
      <div className="mb-6 flex items-center justify-center gap-3">
        <Logo />
        <h1 className="text-xl font-semibold text-zinc-50">Tayyem Deploy</h1>
      </div>
      <Card className="p-6">
        <form onSubmit={submit} className="space-y-4">
          <Field label="Username" htmlFor="u">
            <input id="u" className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus required />
          </Field>
          <Field label="Password" htmlFor="p">
            <input id="p" type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </Field>
          {error && <Alert>{error}</Alert>}
          <Button type="submit" variant="primary" className="w-full" loading={busy}>
            Log in
          </Button>
        </form>
      </Card>
    </div>
  );
}
