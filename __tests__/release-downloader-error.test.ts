import { jest } from '@jest/globals'
import { once } from 'events'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { PassThrough } from 'stream'

import * as handlers from 'typed-rest-client/Handlers.js'
import * as io from '@actions/io'
import * as thc from 'typed-rest-client/HttpClient.js'
import nock from 'nock'

import { FileNotFoundError, HttpError } from '../src/errors.js'
import { IReleaseDownloadSettings } from '../src/download-settings.js'
import { GithubRelease } from '../src/gh-api.js'
import { ReleaseDownloader } from '../src/release-downloader.js'
import { IHttpClientResponse } from 'typed-rest-client/Interfaces.js'

const createSettings = (
  overrides: Partial<IReleaseDownloadSettings> = {}
): IReleaseDownloadSettings => ({
  sourceRepoPath: 'robinraju/probable-potato',
  isLatest: true,
  preRelease: false,
  tag: '',
  id: '',
  fileName: 'test-1.txt',
  tarBall: false,
  zipBall: false,
  extractAssets: false,
  extractPath: '',
  outFilePath: '',
  ...overrides
})

const createRelease = (
  overrides: Partial<GithubRelease> = {}
): GithubRelease => ({
  name: 'Release 1.0.0',
  id: 1,
  tag_name: '1.0.0',
  prerelease: false,
  assets: [
    {
      name: 'test-1.txt',
      url: 'https://api.github.com/repos/robinraju/probable-potato/releases/assets/1'
    }
  ],
  tarball_url:
    'https://api.github.com/repos/robinraju/probable-potato/tarball/1.0.0',
  zipball_url:
    'https://api.github.com/repos/robinraju/probable-potato/zipball/1.0.0',
  ...overrides
})

const getSaveFile = (
  downloader: ReleaseDownloader
): ((
  outputPath: string,
  fileName: string,
  response: IHttpClientResponse
) => Promise<string>) =>
  Reflect.get(downloader, 'saveFile') as (
    outputPath: string,
    fileName: string,
    response: IHttpClientResponse
  ) => Promise<string>

function observeWriteStream(
  message: PassThrough,
  observe: (stream: fs.WriteStream) => void
): void {
  const pipe = message.pipe.bind(message)
  message.pipe = ((
    destination: NodeJS.WritableStream,
    options?: { end?: boolean }
  ): NodeJS.WritableStream => {
    observe(destination as fs.WriteStream)
    return pipe(destination, options)
  }) as typeof message.pipe
}

describe('ReleaseDownloader error handling', () => {
  let downloader: ReleaseDownloader
  let outputFilePath: string

  beforeEach(() => {
    const credentialHandler = new handlers.BearerCredentialHandler('', false)
    const httpClient = new thc.HttpClient('gh-api-client', [credentialHandler])

    outputFilePath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'release-downloader-')
    )
    downloader = new ReleaseDownloader(httpClient, 'https://api.github.com')
  })

  afterEach(async () => {
    nock.cleanAll()
    jest.restoreAllMocks()
    await io.rmRF(outputFilePath)
  })

  test('throws HttpError when the latest release request fails', async () => {
    nock('https://api.github.com')
      .get('/repos/robinraju/probable-potato/releases/latest')
      .reply(404)

    await expect(
      downloader.download(createSettings({ outFilePath: outputFilePath }))
    ).rejects.toThrow(HttpError)
  })

  test('throws HttpError when the release-by-tag request fails', async () => {
    nock('https://api.github.com')
      .get('/repos/robinraju/probable-potato/releases/tags/v9.9.9')
      .reply(404)

    await expect(
      downloader.download(
        createSettings({
          isLatest: false,
          tag: 'v9.9.9',
          outFilePath: outputFilePath
        })
      )
    ).rejects.toThrow(HttpError)
  })

  test('throws HttpError when the release-by-id request fails', async () => {
    nock('https://api.github.com')
      .get('/repos/robinraju/probable-potato/releases/999')
      .reply(404)

    await expect(
      downloader.download(
        createSettings({
          isLatest: false,
          id: '999',
          outFilePath: outputFilePath
        })
      )
    ).rejects.toThrow(HttpError)
  })

  test('throws HttpError when an asset download fails', async () => {
    nock('https://api.github.com')
      .get('/repos/robinraju/probable-potato/releases/latest')
      .reply(200, createRelease())

    nock('https://api.github.com', {
      reqheaders: { accept: 'application/octet-stream' }
    })
      .get('/repos/robinraju/probable-potato/releases/assets/1')
      .reply(404)

    await expect(
      downloader.download(createSettings({ outFilePath: outputFilePath }))
    ).rejects.toThrow(HttpError)
  })

  test('supports valid zero-byte assets', async () => {
    nock('https://api.github.com')
      .get('/repos/robinraju/empty-assets/releases/latest')
      .reply(
        200,
        createRelease({
          assets: [
            {
              name: 'empty.txt',
              url: 'https://api.github.com/repos/robinraju/empty-assets/releases/assets/1'
            }
          ]
        })
      )

    nock('https://api.github.com', {
      reqheaders: { accept: 'application/octet-stream' }
    })
      .get('/repos/robinraju/empty-assets/releases/assets/1')
      .reply(200, '')

    const result = await downloader.download(
      createSettings({
        sourceRepoPath: 'robinraju/empty-assets',
        fileName: 'empty.txt',
        outFilePath: outputFilePath
      })
    )

    expect(result).toHaveLength(1)
    expect(fs.statSync(result[0]).size).toBe(0)
  })

  test('surfaces file write failures as ReleaseDownloaderError', async () => {
    const blockingPath = path.join(outputFilePath, 'blocking-file')

    fs.writeFileSync(blockingPath, 'blocked')

    nock('https://api.github.com')
      .get('/repos/robinraju/probable-potato/releases/latest')
      .reply(200, createRelease())

    nock('https://api.github.com', {
      reqheaders: { accept: 'application/octet-stream' }
    })
      .get('/repos/robinraju/probable-potato/releases/assets/1')
      .reply(200, 'downloaded data')

    await expect(
      downloader.download(createSettings({ outFilePath: blockingPath }))
    ).rejects.toMatchObject({
      name: 'ReleaseDownloaderError',
      message: expect.stringContaining("Failed to write 'test-1.txt'")
    })
  })

  test.each([
    [
      'response error',
      "Download stream failed for 'broken.txt': stream failure"
    ],
    ['file error', "Failed to write 'broken.txt': stream failure"],
    [
      'premature response close',
      "Download failed for 'broken.txt': Premature close"
    ]
  ])(
    'closes both streams without logging success on %s',
    async (direction, expectedMessage) => {
      const saveFile = getSaveFile(downloader)
      const message = new PassThrough()
      const response: IHttpClientResponse = {
        message: message as unknown as http.IncomingMessage,
        readBody: async (): Promise<string> => ''
      }
      const stdout = jest.spyOn(process.stdout, 'write')
      let fileStream: fs.WriteStream | undefined
      observeWriteStream(message, stream => {
        fileStream = stream
        stream.once('open', () => {
          const failedStream = direction === 'file error' ? stream : message
          failedStream.destroy(
            direction === 'premature response close'
              ? undefined
              : new Error('stream failure')
          )
        })
      })

      try {
        await expect(
          saveFile(outputFilePath, 'broken.txt', response)
        ).rejects.toMatchObject({
          name: 'ReleaseDownloaderError',
          message: expectedMessage
        })
        expect(fileStream?.destroyed).toBe(true)
        expect(fileStream?.closed).toBe(true)
        expect(message.destroyed).toBe(true)
        expect(message.closed).toBe(true)
        expect(stdout).not.toHaveBeenCalledWith(
          expect.stringContaining('Downloaded broken.txt')
        )
      } finally {
        if (fileStream && !fileStream.closed) {
          const closed = once(fileStream, 'close')
          fileStream.destroy()
          await closed
        }
        message.destroy()
      }
    }
  )

  test('throws FileNotFoundError when the downloaded file is missing after close', async () => {
    const saveFile = getSaveFile(downloader)
    const missingFilePath = path.resolve(
      outputFilePath,
      'missing-after-close.txt'
    )
    const message = new PassThrough()
    const response: IHttpClientResponse = {
      message: message as unknown as http.IncomingMessage,
      readBody: async (): Promise<string> => ''
    }

    observeWriteStream(message, fileStream => {
      fileStream.once('close', () => {
        if (fs.existsSync(missingFilePath)) {
          fs.unlinkSync(missingFilePath)
        }
      })
    })

    const result = saveFile(outputFilePath, 'missing-after-close.txt', response)
    message.end('downloaded data')

    await expect(result).rejects.toThrow(FileNotFoundError)
  })
})
