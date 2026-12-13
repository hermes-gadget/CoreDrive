// The MQTT.js reader needs a completion even when PUBACK must be withheld.
export async function handle(write: Promise<void>, done: (error?: Error) => void,
  recycle: () => void): Promise<void> {
  try {
    await write;
  } catch (cause) {
    try {
      done(cause instanceof Error ? cause : new Error("Storage failed"));
    } finally {
      recycle();
    }
    return;
  }
  done();
}
