// The real sender module, with only the two outside libraries replaced. Nothing
// is sent: these pin down number handling, the wording, and what a refusal looks like.
const mockCreate = jest.fn();
const mockSendMail = jest.fn();
jest.mock('twilio', () => jest.fn(() => ({ messages: { create: mockCreate } })));
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: mockSendMail })) }));
const s = require('../services/labor-send');

const ENV = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'VELOCITY_EMAIL_PASS'];
beforeEach(() => { jest.clearAllMocks(); for (const k of ENV) delete process.env[k]; });
const setUp = () => { for (const k of ENV) process.env[k] = 'test'; };

test('the real libraries are installed', () => {
  expect(() => jest.requireActual('twilio')).not.toThrow();
  expect(() => jest.requireActual('nodemailer')).not.toThrow();
});

test('phone numbers come out one way, and anything not a US number is refused', () => {
  for (const ok of ['5552010101', '(555) 201-0101', '1-555-201-0101', '+1 555 201 0101']) expect(s.normPhone(ok)).toBe('+15552010101');
  for (const bad of ['201-0101', '0552010101', '+44 20 7946 0958', '', null, 'call me']) expect(s.normPhone(bad)).toBeNull();
});

test('emails are lower-cased and checked', () => {
  expect(s.normEmail(' Store@Example.com ')).toBe('store@example.com');
  for (const bad of ['store', 'a@b', 'a b@c.co', null]) expect(s.normEmail(bad)).toBeNull();
});

test('the message fits in two text segments, in plain characters, even at its longest', () => {
  const m = s.message({
    storeName: 'Store With A Fairly Long Name Indeed', label: 'P13 W4', range: 'Dec 22-Dec 28',
    forecast: 117712.4, target: 19876.6, up: { sales: 118712.4, target: 20012.2 }, down: { sales: 116712.4, target: 19741.1 },
    sender: 'Christopher', first: true,
  });
  expect(m.length).toBeLessThanOrEqual(320);
  expect(m).toMatch(/^[\x20-\x7E]+$/);
  expect(m).toContain('forecast sales $117,712. Your HotSchedules labor target is $19,877 (16.9%). If you think the forecast needs to be adjusted, let me know.');
  expect(m).toContain('Text me once your schedule is finalized so I can review it.');
  expect(m.endsWith('- Christopher Reply STOP to opt out.')).toBe(true);
});

test('with nothing set up, nothing is attempted', async () => {
  expect(s.configured()).toEqual({ sms: false, email: false });
  await expect(s.sendSms('+15552010101', 'x')).rejects.toThrow('Texting is not set up');
  await expect(s.sendEmail('a@b.co', 's', 'x')).rejects.toThrow('Email is not set up');
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockSendMail).not.toHaveBeenCalled();
});

test('a text goes from the configured number; an email is plain text', async () => {
  setUp();
  await s.sendSms('+15552010101', 'hello');
  expect(mockCreate).toHaveBeenCalledWith({ to: '+15552010101', from: 'test', body: 'hello' });
  await s.sendEmail('a@b.co', 'subject', 'hello');
  expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@b.co', subject: 'subject', text: 'hello' }));
});

test('a number that replied STOP comes back marked as opted out; other failures do not', async () => {
  setUp();
  mockCreate.mockRejectedValueOnce(Object.assign(new Error('blocked'), { code: 21610 }));
  await expect(s.sendSms('+15552010101', 'x')).rejects.toMatchObject({ optedOut: true, message: 'This number opted out of texts' });
  mockCreate.mockRejectedValueOnce(Object.assign(new Error('Invalid number'), { code: 21211 }));
  await expect(s.sendSms('+15552010101', 'x')).rejects.toMatchObject({ optedOut: false, message: 'Invalid number' });
});

test('the pacing message says over or under in plain characters and fits in two text segments', () => {
  const over = s.paceMessage({ storeName: 'Store With A Fairly Long Name Indeed', label: 'P13 W4', diff: -186.4, sender: 'Christopher', first: true });
  expect(over).toBe('Store With A Fairly Long Name Indeed P13 W4 pacing: based on the labor you have already used and what you have left scheduled this week, you will overuse labor by $186. Text me what adjustments you are making to ensure you hit labor. - Christopher Reply STOP to opt out.');
  expect(over.length).toBeLessThanOrEqual(320);
  expect(over).toMatch(/^[\x20-\x7E]+$/);
  expect(s.paceMessage({ storeName: 'Store One', label: 'P1 W1', diff: 40, sender: 'Coach' })).toContain('you are on pace to finish $40 under your labor target. Keep it there. - Coach');
});
