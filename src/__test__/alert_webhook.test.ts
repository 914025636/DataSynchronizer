const mockFetch = jest.fn();
jest.mock('node-fetch', () => mockFetch);
import { sendAlert } from '../alerts/webhook';

const answer = (status: number, body: string) => ({ status, text: async () => body });

describe('sendAlert', () => {
  afterEach(() => {
    delete process.env.ALERT_WEBHOOK_URL;
    jest.resetAllMocks();
  });

  it.each([
    ['https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', { msgtype: 'text', text: { content: 'title\ntext' } }, '{"errcode":0}'],
    ['https://oapi.dingtalk.com/robot/send?access_token=k', { msgtype: 'text', text: { content: 'title\ntext' } }, '{"errcode":0}'],
    ['https://open.feishu.cn/open-apis/bot/v2/hook/k', { msg_type: 'text', content: { text: 'title\ntext' } }, '{"code":0}'],
    ['https://sctapi.ftqq.com/k.send', { title: 'title', desp: 'text' }, '{"code":0}'],
    ['https://api.day.app/k', { title: 'title', body: 'text' }, '{"code":200}'],
    ['https://example.com/hook', { text: 'title\ntext' }, 'ok'],
  ])('uses the message format of %s', async (url, body, reply) => {
    process.env.ALERT_WEBHOOK_URL = url;
    mockFetch.mockResolvedValue(answer(200, reply));
    await expect(sendAlert('title', 'text')).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual(body);
  });

  it.each([
    ['https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret', 200, '{"errcode":93000,"errmsg":"invalid webhook url"}'],
    ['https://open.feishu.cn/open-apis/bot/v2/hook/secret', 200, '<html>'],
    ['https://example.com/secret', 500, ''],
  ])('treats a rejected message as a failure: %s %d', async (url, status, reply) => {
    process.env.ALERT_WEBHOOK_URL = url;
    mockFetch.mockResolvedValue(answer(status, reply));
    await expect(sendAlert('title', 'text')).rejects.toThrow('was rejected');
  });

  it('never repeats the address, which contains the access key', async () => {
    process.env.ALERT_WEBHOOK_URL = 'https://example.com/secret';
    mockFetch.mockRejectedValue(Object.assign(new Error('request to https://example.com/secret failed'), { code: 'ENOTFOUND' }));
    const failure: Error = await sendAlert('title', 'text').catch((error) => error);
    expect(failure.message).toBe('Alert could not be sent to example.com: ENOTFOUND');
    expect(String(failure.stack)).not.toContain('secret');
  });
});
