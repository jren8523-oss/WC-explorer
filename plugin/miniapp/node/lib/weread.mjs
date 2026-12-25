import { AppError, sleep, truncate } from './util.mjs';
import { LOGIN_STATE_JS, CLOSE_MODAL_JS, CLICK_LOGIN_JS, GET_QR_JS, buildSearchJs, buildResolveAccountJs, buildAccountListJs, buildAccountLinksJs, buildArticlePageJs } from './weread-scripts.mjs';

export class WereadClient {
  constructor({ ab, logger }) {
    this.ab = ab;
    this.logger = logger;
    this.lastCheck = { state: 'unknown', checkedAt: 0 };
  }

  getLoginSnapshot() {
    return { state: this.lastCheck.state, checkedAt: this.lastCheck.checkedAt };
  }

  async checkLogin() {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const r = await this.ab.evalJson(LOGIN_STATE_JS, { timeoutMs: 15000 });
      const loggedIn = !!(r && r.loggedIn === true);
      this.lastCheck = { state: loggedIn ? 'logged_in' : 'logged_out', checkedAt: Date.now() };
      return this.lastCheck.state;
    }, { immediate: true });
  }

  async startLoginQr() {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const st = await this.ab.evalJson(LOGIN_STATE_JS, { timeoutMs: 15000 });
      if (st && st.loggedIn === true) {
        this.lastCheck = { state: 'logged_in', checkedAt: Date.now() };
        throw new AppError('ALREADY_LOGGED_IN', '当前已登录微信读书', 409);
      }
      this.lastCheck = { state: 'logged_out', checkedAt: Date.now() };
      await this.ab.evalJson(CLOSE_MODAL_JS, { timeoutMs: 10000 }).catch(() => 'none');
      await sleep(2000);
      await this.ab.evalJson(CLICK_LOGIN_JS, { timeoutMs: 10000 });
      await sleep(6000);
      let qr = await this.ab.evalJson(GET_QR_JS, { timeoutMs: 10000 });
      if (!qr || typeof qr.src !== 'string' || !qr.src.startsWith('data:image/png;base64,')) {
        await sleep(2500);
        qr = await this.ab.evalJson(GET_QR_JS, { timeoutMs: 10000 });
      }
      if (!qr || typeof qr.src !== 'string' || !qr.src.startsWith('data:image/png;base64,')) {
        throw new AppError('LOGIN_QR_FAILED', '未能获取登录二维码，请稍后重试', 502);
      }
      return { dataUrl: qr.src, issuedAt: Date.now() };
    }, { immediate: true });
  }

  async searchAll(keyword) {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const res = await this.ab.evalJson(buildSearchJs(keyword), { timeoutMs: 120000 });
      if (!res || res.ok !== true) {
        if (res && res.error === 'NEED_LOGIN') {
          this.lastCheck = { state: 'logged_out', checkedAt: Date.now() };
          throw new AppError('NEED_LOGIN', '微信读书登录已失效，请重新登录', 401);
        }
        if (res && res.error === 'NOT_JSON') {
          this.lastCheck = { state: 'logged_out', checkedAt: Date.now() };
          throw new AppError('NEED_LOGIN', '微信读书登录可能已失效，请重新登录后重试', 401);
        }
        throw new AppError('SEARCH_FAILED', '搜索失败，请稍后重试', 502);
      }
      return res;
    });
  }

  async refreshWereadPage() {
    try { await this.ab.goto('https://weread.qq.com/'); } catch { /* ignore */ }
    await sleep(5000);
  }

  async evalWithSessionRetry(js, timeoutMs) {
    let res = await this.ab.evalJson(js, { timeoutMs });
    if (res && res.error === 'need_login') {
      // 页面长时间未刷新会导致会话超时（-2012）：刷新页面续期后重试一次
      await this.refreshWereadPage();
      res = await this.ab.evalJson(js, { timeoutMs });
      if (res && res.error === 'need_login') {
        this.lastCheck = { state: 'logged_out', checkedAt: Date.now() };
        throw new AppError('NEED_LOGIN', '微信读书登录已失效，请重新登录', 401);
      }
      this.lastCheck = { state: 'logged_in', checkedAt: Date.now() };
    }
    return res;
  }

  async resolveAccountByName(name) {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const res = await this.evalWithSessionRetry(buildResolveAccountJs(name), 180000);
      if (!res || typeof res !== 'object') throw new AppError('SEARCH_FAILED', '解析公众号失败，请稍后重试', 502);
      if (res.ok === true && typeof res.bookId === 'string' && /^MP_WXS_\d+$/.test(res.bookId)) {
        return { bookId: res.bookId, name: String(res.name || name), matchType: res.matchType || '' };
      }
      if (res.error === 'not_indexed') {
        throw new AppError('ACCOUNT_NOT_FOUND', '未在微信读书中检索到「' + truncate(name, 30) + '」这个公众号，可能未被收录。可改为粘贴该号任意一篇文章的链接再查询', 404);
      }
      if (res.error === 'no_bookid') {
        throw new AppError('ACCOUNT_NOT_FOUND', '检索到相关文章，但未能解析公众号标识。请粘贴该号任意一篇文章的链接再查询', 404);
      }
      throw new AppError('SEARCH_FAILED', '解析公众号失败，请稍后重试', 502);
    });
  }

  async fetchAccountArticles(bookId) {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const res = await this.evalWithSessionRetry(buildAccountListJs(bookId), 180000);
      if (!res || typeof res !== 'object') throw new AppError('SEARCH_FAILED', '拉取文章列表失败，请稍后重试', 502);
      if (!Array.isArray(res.articles)) {
        const detail = res.error && res.error !== 'bad_response' ? '（' + truncate(String(res.error), 40) + '）' : '';
        throw new AppError('SEARCH_FAILED', '拉取文章列表失败' + detail + '，请稍后重试', 502);
      }
      return { articles: res.articles, pages: res.pages || 0 };
    });
  }

  async fetchArticlePage(bookId, offset) {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      let res = await this.ab.evalJson(buildArticlePageJs(bookId, offset), { timeoutMs: 90000 });
      if (res && res.error === 'need_login') {
        await this.refreshWereadPage();
        res = await this.ab.evalJson(buildArticlePageJs(bookId, offset), { timeoutMs: 90000 });
        if (res && res.error === 'need_login') {
          this.lastCheck = { state: 'logged_out', checkedAt: Date.now() };
          throw new AppError('NEED_LOGIN', '微信读书登录已失效，请重新登录', 401);
        }
        this.lastCheck = { state: 'logged_in', checkedAt: Date.now() };
      }
      if (!res || typeof res !== 'object') throw new AppError('SEARCH_FAILED', '加载更多失败，请稍后重试', 502);
      if (res.error === 'rate_limited') throw new AppError('RATE_LIMITED', '微信读书暂时限制了翻页接口（请求频率过高），请稍后再点「下一页」', 429);
      if (!Array.isArray(res.articles)) throw new AppError('SEARCH_FAILED', '加载更多失败，请稍后重试', 502);
      return { articles: res.articles };
    });
  }

  async extractAccountLinks(reviewIds) {
    return this.ab.exclusive(async () => {
      await this.ab.ensureWereadPage();
      const res = await this.ab.evalJson(buildAccountLinksJs(reviewIds), { timeoutMs: 180000 });
      if (!res || !Array.isArray(res.items)) throw new AppError('SEARCH_FAILED', '提取原文链接失败，请稍后重试', 502);
      return res.items;
    });
  }
}
