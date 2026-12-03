export class CloudError extends Error {
  constructor(status) {
    super(`Print service returned HTTP ${status}.`);
    this.status = status;
  }
}
export class CloudClient {
  constructor(config, fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
  }
  async post(path, body) {
    const response = await this.fetcher(`${this.config.api}${path}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${this.config.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CloudError(response.status);
    }
    const reader = response.body.getReader();
    const parts = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > 3 * 1024 * 1024)
          throw new Error('Print service response exceeded the size limit.');
        parts.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  }
  claim(
    instanceId,
    printerKeys = Object.keys(
      this.config.printers ?? { kot: null, receipt: null }
    )
  ) {
    return this.post('/claim', { instanceId, printerKeys });
  }
  start(job) {
    return this.post(`/jobs/${encodeURIComponent(job.id)}/start`, {
      leaseToken: job.leaseToken,
    });
  }
  result(entry) {
    return this.post(`/jobs/${encodeURIComponent(entry.id)}/result`, {
      leaseToken: entry.leaseToken,
      status: entry.status,
      ...(entry.error ? { error: entry.error } : {}),
    });
  }
}
