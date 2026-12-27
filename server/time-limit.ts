// Paseo fails an operation whose hook runs longer than 30 seconds, so nothing here waits without an end.
/** Settles as `work` does, but rejects when that takes longer than `ms`. The work itself goes on. */
export async function withTimeLimit<T>(work: Promise<T>, ms: number, message = "Paseo did not answer in time."): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
