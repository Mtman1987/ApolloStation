'use client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { rewardsData } from '@/lib/data';
import { PlaceHolderImages } from '@/lib/placeholder-images';
import { PlusCircle, Trophy } from 'lucide-react';
import Image from 'next/image';

export default function RewardsPage() {
  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold font-headline tracking-tight">
          Rewards Store
        </h1>
        <Dialog>
          <DialogTrigger asChild>
            <Button>
              <PlusCircle className="mr-2 h-4 w-4" />
              Create Reward
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[425px]">
            <DialogHeader>
              <DialogTitle className='font-headline'>Create New Reward</DialogTitle>
              <DialogDescription>
                Add a new item that viewers can redeem with their points.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="grid grid-cols-4 items-center gap-4">
                <Label htmlFor="name" className="text-right">
                  Name
                </Label>
                <Input id="name" placeholder="VIP Discord Role" className="col-span-3" />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label htmlFor="cost" className="text-right">
                  Point Cost
                </Label>
                <Input id="cost" type="number" placeholder="5000" className="col-span-3" />
              </div>
              <div className="grid grid-cols-4 items-start gap-4">
                <Label htmlFor="description" className="text-right mt-2">
                  Description
                </Label>
                <Textarea id="description" placeholder="A special role in Discord." className="col-span-3" />
              </div>
            </div>
            <DialogFooter>
              <Button type="submit">Create Reward</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {rewardsData.map(reward => {
          const iconImage = PlaceHolderImages.find(img => img.id === reward.iconImageId);
          return (
            <Card key={reward.id} className="flex flex-col">
              <CardHeader className="flex flex-row items-start gap-4 space-y-0">
                {iconImage && (
                  <div className="relative h-12 w-12 shrink-0">
                    <Image
                      src={iconImage.imageUrl}
                      alt={reward.name}
                      width={48}
                      height={48}
                      className="rounded-lg object-cover"
                      data-ai-hint={iconImage.imageHint}
                    />
                  </div>
                )}
                <div className="flex-1">
                  <CardTitle className="font-headline text-lg">{reward.name}</CardTitle>
                  <CardDescription>{reward.description}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex-grow" />
              <CardFooter className="flex justify-between items-center">
                <div className="flex items-center gap-2 font-bold text-primary">
                  <Trophy className="h-5 w-5" />
                  <span>{reward.cost.toLocaleString()}</span>
                </div>
                <Button variant="outline">Edit</Button>
              </CardFooter>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
