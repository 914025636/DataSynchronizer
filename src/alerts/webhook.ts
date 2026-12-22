import fetch from 'node-fetch';

type AlertService = {
  hosts: string[];
  body: (title: string, text: string) => object;
  // These services answer failures with HTTP 200 and a code in the body
  code?: string;
  success?: number;
};

// The title is part of every text, because DingTalk and Feishu can require a keyword in each message
const plainText = (title: string, text: string): string => `${title}\n${text}`;

const services: AlertService[] = [
  {
    hosts: ['qyapi.weixin.qq.com', 'oapi.dingtalk.com'],
    body: (title, text) => ({ msgtype: 'text', text: { content: plainText(title, text) } }),
    code: 'errcode',
    success: 0,
  },
  {
    hosts: ['open.feishu.cn', 'open.larksuite.com'],
    body: (title, text) => ({ msg_type: 'text', content: { text: plainText(title, text) } }),
    code: 'code',
    success: 0,
  },
  { hosts: ['sctapi.ftqq.com'], body: (title, text) => ({ title, desp: text }), code: 'code', success: 0 },
  { hosts: ['api.day.app'], body: (title, text) => ({ title, body: text }), code: 'code', success: 200 },
];

const otherService: AlertService = { hosts: [], body: (title, text) => ({ text: plainText(title, text) }) };

export const alertWebhookUrl = (): string => (process.env.ALERT_WEBHOOK_URL || '').trim();

// Errors never contain the address, because it includes the access key
export const sendAlert = async (title: string, text: string): Promise<void> => {
  const url = alertWebhookUrl();
  let host: string;
  try {
    ({ host } = new URL(url));
  } catch (error) {
    throw new Error('ALERT_WEBHOOK_URL is not a valid address');
  }
  const service = services.find(({ hosts }) => hosts.includes(host)) || otherService;

  let status: number;
  let reply: string;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(service.body(title, text)),
      timeout: 10000,
    });
    status = response.status;
    reply = await response.text();
  } catch (error) {
    throw new Error(`Alert could not be sent to ${host}: ${error.code || error.type || error.name}`);
  }

  let accepted = status >= 200 && status < 300;
  if (accepted && service.code) {
    try {
      accepted = JSON.parse(reply)[service.code] === service.success;
    } catch (error) {
      accepted = false;
    }
  }
  if (!accepted) throw new Error(`Alert was rejected by ${host}: HTTP ${status} ${reply.slice(0, 200)}`);
};
