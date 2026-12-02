import { optimizedMedia } from "./optimizedMedia";

export type DonationTutorialStep = {
  title: string;
  description: string;
  image: {
    src: string;
    alt: string;
    width: number;
    height: number;
    detail?: { src: string; previewWidth: number };
  };
  copyText?: string;
};

export const donationPurpose = "捐贈機械工程學系火箭競賽相關經費專用";

// 保留各步驟素材的實際檔名；替換截圖時同步更新路徑與尺寸。
export const donationTutorialSteps: readonly DonationTutorialStep[] = [
  {
    title: "進入元智大學捐款網站",
    description: "進入元智大學官方捐款網站，準備開始捐款。",
    image: {
      src: "/images/donation-guide/step-1-entry.webp",
      alt: "元智大學官方捐款網站入口截圖",
      width: 3838,
      height: 2029,
      detail: { src: optimizedMedia.donationEntryDetail.src, previewWidth: 1920 },
    },
  },
  {
    title: "選擇指定捐款",
    description: `在捐款類別勾選「指定捐款」，並於指定用途輸入「${donationPurpose}」。`,
    image: { src: optimizedMedia.donationPurpose.src, alt: "選擇指定捐款與填寫指定用途的教學截圖", width: 826, height: 276 },
    copyText: donationPurpose,
  },
  {
    title: "選擇捐款方式及金額",
    description: "選擇適合的捐款方式，並選擇預設金額或自行輸入捐款金額。",
    image: { src: optimizedMedia.donationAmount.src, alt: "選擇捐款方式與捐款金額的教學截圖", width: 837, height: 436 },
  },
  {
    title: "填寫基本資料",
    description: "依照官方表單填寫捐款人基本資料、聯絡資訊及收據資料。",
    image: { src: optimizedMedia.donationDonor.src, alt: "填寫捐款人基本資料、聯絡與收據資訊的教學截圖", width: 1918, height: 1783 },
  },
  {
    title: "確認並送出",
    description: "確認所有捐款資料正確後，點擊「確認送出」，並依所選捐款方式完成後續程序。",
    image: { src: optimizedMedia.donationConfirmation.src, alt: "確認捐款資料並送出的教學截圖", width: 1939, height: 1885 },
  },
];
