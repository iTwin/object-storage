/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/
import type { TokenCredential } from "@azure/core-auth";
import {
  BlobSASPermissions,
  BlobServiceClient,
  ContainerSASPermissions,
  generateBlobSASQueryParameters,
  StorageSharedKeyCredential,
  UserDelegationKey,
} from "@azure/storage-blob";
import { expect, use } from "chai";
import * as chaiAsPromised from "chai-as-promised";
import { restore, stub, useFakeTimers } from "sinon";
import type { SinonFakeTimers, SinonStub } from "sinon";

import { ObjectDirectory, ObjectReference } from "@itwin/object-storage-core";

import {
  AzureServerStorage,
  AzureServerStorageConfig,
  AzureServerStorageCredentialConfig,
  BlobServiceClientWrapper,
  BlobServiceClientWrapperFactory,
} from "../../../server";

use(chaiAsPromised);

const accountName = "account";
const accountKey = Buffer.from("test-account-key").toString("base64");
const baseUrl = `https://${accountName}.blob.core.windows.net`;
const now = Date.UTC(2026, 0, 1);
const hour = 60 * 60 * 1000;
const day = 24 * hour;
const maxCredentialExpiry = 7 * day - 5 * 60 * 1000;

const credential: TokenCredential = {
  getToken: () => {
    throw new Error("credential must not be used to sign SAS");
  },
};

const reference: ObjectReference = {
  baseDirectory: "container",
  relativeDirectory: "dir",
  objectName: "object.bim",
};
const directory: ObjectDirectory = {
  baseDirectory: "container",
  relativeDirectory: "dir",
};

function delegationKey(): UserDelegationKey {
  return {
    signedObjectId: "00000000-0000-0000-0000-000000000001",
    signedTenantId: "00000000-0000-0000-0000-000000000002",
    signedStartsOn: new Date(now - 5 * 60 * 1000),
    signedExpiresOn: new Date(now - 5 * 60 * 1000 + 7 * day),
    signedService: "b",
    signedVersion: "2025-01-05",
    value: Buffer.from("test-delegation-key").toString("base64"),
  };
}

type Signer = (
  permissions: BlobSASPermissions | ContainerSASPermissions,
  expiresOn: Date,
  blobName?: string
) => string;

const sharedKeySigner: Signer = (permissions, expiresOn, blobName) =>
  generateBlobSASQueryParameters(
    { containerName: "container", blobName, permissions, expiresOn },
    new StorageSharedKeyCredential(accountName, accountKey)
  ).toString();

const delegationSigner: Signer = (permissions, expiresOn, blobName) =>
  generateBlobSASQueryParameters(
    { containerName: "container", blobName, permissions, expiresOn },
    delegationKey(),
    accountName
  ).toString();

async function expectAllSasOutputs(
  storage: AzureServerStorage,
  sign: Signer,
  afterCalls: (passedExpiresOn: Date) => void = () => undefined
): Promise<void> {
  const expiresOn = new Date(now + hour);
  const passedExpiresOn = new Date(expiresOn);
  const expiry = { expiresOn: passedExpiresOn };
  const blobUrl = `${baseUrl}/container/dir/object.bim`;
  const read = BlobSASPermissions.parse("r");
  const write = BlobSASPermissions.parse("w");
  const all = ContainerSASPermissions.from({
    read: true,
    write: true,
    delete: true,
    list: true,
  });

  const outputs = Promise.all([
    storage.getDownloadUrl(reference, expiry),
    storage.getUploadUrl(reference, expiry),
    storage.getDownloadConfig(directory, expiry),
    storage.getUploadConfig(directory, expiry),
    storage.getDirectoryAccessConfig(directory, expiry),
  ]);
  afterCalls(passedExpiresOn);
  const [downloadUrl, uploadUrl, ...configs] = await outputs;

  expect(downloadUrl).to.equal(
    `${blobUrl}?${sign(read, expiresOn, "dir/object.bim")}`
  );
  expect(uploadUrl).to.equal(
    `${blobUrl}?${sign(write, expiresOn, "dir/object.bim")}`
  );
  expect(configs.map((config) => config.authentication)).to.deep.equal([
    sign(read, expiresOn),
    sign(write, expiresOn),
    sign(all, expiresOn),
  ]);
  expect(configs.map((config) => config.expiration)).to.deep.equal([
    expiresOn,
    expiresOn,
    expiresOn,
  ]);
}

describe(`${AzureServerStorage.name} SAS signing`, () => {
  let clock: SinonFakeTimers;
  let client: BlobServiceClientWrapper;
  let getUserDelegationKey: SinonStub;

  beforeEach(() => {
    clock = useFakeTimers({ now, toFake: ["Date"] });
    client = new BlobServiceClientWrapper(new BlobServiceClient(baseUrl));
    getUserDelegationKey = stub(client, "getUserDelegationKey").callsFake(() =>
      Promise.resolve(delegationKey())
    );
  });

  afterEach(() => {
    restore();
  });

  function sharedKeyStorage(): AzureServerStorage {
    const config: AzureServerStorageConfig = {
      accountName,
      accountKey,
      baseUrl,
    };
    return new AzureServerStorage(config, client);
  }

  function credentialStorage(): AzureServerStorage {
    const config: AzureServerStorageCredentialConfig = {
      accountName,
      baseUrl,
      credential,
    };
    return new AzureServerStorage(config, client);
  }

  describe("shared key", () => {
    it("should sign all SAS outputs with the account key", async () => {
      await expectAllSasOutputs(sharedKeyStorage(), sharedKeySigner);
      expect(getUserDelegationKey.called).to.be.false;
    });

    it("should sign the blob the caller passed even if the reference changes afterwards", async () => {
      const expiresOn = new Date(now + hour);
      const mutableReference = { ...reference };
      const url = sharedKeyStorage().getDownloadUrl(mutableReference, {
        expiresOn,
      });
      mutableReference.objectName = "other.bim";

      expect(await url).to.equal(
        `${baseUrl}/container/dir/object.bim?${sharedKeySigner(
          BlobSASPermissions.parse("r"),
          expiresOn,
          "dir/object.bim"
        )}`
      );
    });

    it("should sign the expiry the caller passed even if the date changes afterwards", async () => {
      await expectAllSasOutputs(
        sharedKeyStorage(),
        sharedKeySigner,
        (passedExpiresOn) => {
          passedExpiresOn.setTime(now + 30 * day);
        }
      );
    });
  });

  describe("token credential", () => {
    it("should sign all SAS outputs with a user delegation key", async () => {
      await expectAllSasOutputs(credentialStorage(), delegationSigner);
    });

    it("should sign the expiry the caller passed even if the date changes while the key request is pending", async () => {
      let resolveKey: (key: UserDelegationKey) => void = () => undefined;
      getUserDelegationKey.onFirstCall().returns(
        new Promise<UserDelegationKey>((resolve) => {
          resolveKey = resolve;
        })
      );

      await expectAllSasOutputs(
        credentialStorage(),
        delegationSigner,
        (passedExpiresOn) => {
          passedExpiresOn.setTime(now + 30 * day);
          resolveKey(delegationKey());
        }
      );
      expect(getUserDelegationKey.calledOnce).to.be.true;
    });

    it("should use the credential when accountKey is also present", async () => {
      const config = { accountName, accountKey, baseUrl, credential };
      await expectAllSasOutputs(
        new AzureServerStorage(config, client),
        delegationSigner
      );
    });

    it("should request a 7 day key started 5 minutes ago", async () => {
      await credentialStorage().getDownloadUrl(reference);

      expect(getUserDelegationKey.calledOnce).to.be.true;
      const [startsOn, expiresOn] = getUserDelegationKey.firstCall.args as [
        Date,
        Date
      ];
      expect(startsOn.getTime()).to.equal(now - 5 * 60 * 1000);
      expect(expiresOn.getTime()).to.equal(now - 5 * 60 * 1000 + 7 * day);
    });

    it("should reuse the key until the SAS would outlive it", async () => {
      const storage = credentialStorage();
      await storage.getDownloadUrl(reference);
      clock.tick(6 * day + 22 * hour);
      await storage.getUploadUrl(reference);
      expect(getUserDelegationKey.calledOnce).to.be.true;

      clock.tick(hour);
      await storage.getDownloadUrl(reference);
      expect(getUserDelegationKey.calledTwice).to.be.true;
    });

    it("should reject all waiters on failure and retry on the next call", async () => {
      const error = new Error("key request failed");
      getUserDelegationKey.onFirstCall().rejects(error);
      const storage = credentialStorage();

      const download = storage.getDownloadUrl(reference);
      const upload = storage.getUploadUrl(reference);
      await expect(download).to.eventually.be.rejectedWith(
        Error,
        "key request failed"
      );
      await expect(upload).to.eventually.be.rejectedWith(
        Error,
        "key request failed"
      );

      await storage.getDownloadUrl(reference);
      expect(getUserDelegationKey.calledTwice).to.be.true;
    });

    it("should allow SAS expiry up to 7 days minus 5 minutes", async () => {
      clock.tick(500);
      await credentialStorage().getDownloadUrl(reference, {
        expiresInSeconds: maxCredentialExpiry / 1000,
      });
      expect(getUserDelegationKey.calledOnce).to.be.true;
    });

    it("should reject SAS expiry of 7 days without requesting a key", async () => {
      await expect(
        credentialStorage().getDownloadUrl(reference, {
          expiresInSeconds: 7 * 24 * 60 * 60,
        })
      ).to.eventually.be.rejectedWith(
        Error,
        "SAS expiry exceeds user delegation key expiry"
      );
      expect(getUserDelegationKey.called).to.be.false;
    });
  });
});

describe(`${BlobServiceClientWrapperFactory.name}`, () => {
  function clientCredential(wrapper: BlobServiceClientWrapper): unknown {
    return wrapper.getContainerClient("container").credential;
  }

  it("should authenticate with the token credential", () => {
    const wrapper = new BlobServiceClientWrapperFactory().create({
      accountName,
      baseUrl,
      credential,
    });
    expect(clientCredential(wrapper)).to.equal(credential);
  });

  it("should throw instead of creating an anonymous client if credential is undefined", () => {
    expect(() =>
      new BlobServiceClientWrapperFactory().create({
        accountName,
        baseUrl,
        credential: undefined as unknown as TokenCredential,
      })
    ).to.throw(TypeError);
  });
});
