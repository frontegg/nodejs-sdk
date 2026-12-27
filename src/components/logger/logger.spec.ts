import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { Writable } from 'stream';
import * as winston from 'winston';
import type LoggerType from './index';

describe('Logger', () => {
  let output: string;
  let Logger: typeof LoggerType;

  beforeEach(() => {
    output = '';
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    const createLogger = winston.createLogger;
    jest.isolateModules(() => {
      jest.doMock('winston', () => ({
        ...jest.requireActual('winston'),
        createLogger: (options: winston.LoggerOptions) =>
          createLogger({ ...options, transports: [new winston.transports.Stream({ stream })] }),
      }));
      Logger = require('./index').default;
    });
  });

  afterEach(() => {
    jest.dontMock('winston');
  });

  it('should not write request credentials when logging an axios error', async () => {
    const axiosMock = new MockAdapter(axios);
    axiosMock.onPost('/token').reply(401, { errors: ['Unauthorized'] });
    const error = await axios
      .post('/token', { secret: 'body-credential' }, { headers: { Authorization: 'Basic header-credential' } })
      .catch((e) => e);
    axiosMock.restore();

    Logger.error('request failed', error);

    expect(output).toContain('request failed');
    expect(output).toContain('401');
    expect(output).not.toContain('body-credential');
    expect(output).not.toContain('header-credential');
  });

  it('should keep other metadata', () => {
    Logger.error('something failed', { reason: 'some-reason' });

    expect(output).toContain('some-reason');
  });
});
