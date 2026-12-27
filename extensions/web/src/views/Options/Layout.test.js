import { fetchLatestVersion } from "./Layout";

// The version check does not render the settings UI or read extension storage.
jest.mock("./Navigator", () => () => null);
jest.mock("./Header", () => () => null);
jest.mock("../../hooks/I18n", () => ({ useI18n: jest.fn() }));

describe("fetchLatestVersion", () => {
  const originalVersionUrl = process.env.REACT_APP_VERSION_URL;
  const originalGithubVersionUrl = process.env.REACT_APP_VERSION_URL_GITHUB;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.REACT_APP_VERSION_URL = "https://primary.example/version.txt";
    process.env.REACT_APP_VERSION_URL_GITHUB =
      "https://github.example/version.txt";
    global.fetch = jest.fn();
  });

  afterEach(() => {
    if (originalVersionUrl === undefined) {
      delete process.env.REACT_APP_VERSION_URL;
    } else {
      process.env.REACT_APP_VERSION_URL = originalVersionUrl;
    }
    if (originalGithubVersionUrl === undefined) {
      delete process.env.REACT_APP_VERSION_URL_GITHUB;
    } else {
      process.env.REACT_APP_VERSION_URL_GITHUB = originalGithubVersionUrl;
    }
    if (originalFetch === undefined) {
      delete global.fetch;
    } else {
      global.fetch = originalFetch;
    }
  });

  test("stops after a successful primary request", async () => {
    global.fetch.mockResolvedValueOnce({
      ok: true,
      text: async () => " 2.0.30 ",
    });

    await expect(fetchLatestVersion()).resolves.toBe("2.0.30");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toMatch(
      /^https:\/\/primary\.example\/version\.txt\?t=\d+$/
    );
  });

  test("retries the GitHub URL once when the primary URL fails", async () => {
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce({ ok: true, text: async () => " 2.0.29\n" });

    await expect(fetchLatestVersion()).resolves.toBe("2.0.29");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][0]).toMatch(
      /^https:\/\/primary\.example\/version\.txt\?t=\d+$/
    );
    expect(global.fetch.mock.calls[1][0]).toMatch(
      /^https:\/\/github\.example\/version\.txt\?t=\d+$/
    );
  });

  test("reports the last failure after both requests fail", async () => {
    global.fetch
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ok: false, status: 503 });

    await expect(fetchLatestVersion()).rejects.toThrow(
      "Version request failed: 503"
    );
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
